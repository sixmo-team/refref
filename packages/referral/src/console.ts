import { partnerInstalled, partnerSchema, schema, type DBType } from "@refref/coredb";
import { referralIdentifierSchema } from "@refref/types";
import { consoleContracts, type ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { participantKindSchema } from "@refref/api-contracts/v1";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  ilike,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { adjustedAmountSql, rewardLedger } from "./ledger.js";
import { coveredBuyer, periodFacts } from "./analytics.js";
import { assertWebsiteRemovable } from "./link-destinations.js";
import { withReferralVoids } from "./referral-void.js";
import {
  fail,
  operation,
  workspaceOperation,
  type Principal,
  type Transaction,
} from "./service.js";

/*
 * The Console operations that had Console-only queries, and the Console reads
 * of the `rewardLedger` projection. Each service takes the
 * principal and the request of its Console contract, with the `projectId` of
 * the Project that the request names. `operation` finds that Project in the
 * principal's Workspace, and each query is scoped to it. The Console
 * adapters check the Workspace role before they call a service.
 */

/** The Project that the request names, added to each Console request. */
const projectScope = { projectId: referralIdentifierSchema };
const projectOnly =
  consoleContracts["project.get"].request.safeExtend(projectScope);
const byId =
  consoleContracts["program.getById"].request.safeExtend(projectScope);
const projectUpdate =
  consoleContracts["project.update"].request.safeExtend(projectScope);
const qualifyingUpdate =
  consoleContracts["project.updateQualifyingEventTypes"].request.safeExtend(
    projectScope,
  );
const mobileAppUpdate =
  consoleContracts["project.updateMobileApp"].request.safeExtend(projectScope);
const byProgram =
  consoleContracts["benefitRules.getByProgram"].request.safeExtend(
    projectScope,
  );
const byRule =
  consoleContracts["benefitRules.terms"].request.safeExtend(projectScope);
const searchQuery =
  consoleContracts["search.global"].request.safeExtend(projectScope);
const partnerSearchQuery =
  consoleContracts["partner.search"].request.safeExtend(projectScope);
const programSummary =
  consoleContracts["analytics.summary"].request.safeExtend(projectScope);
const analyticsPeriod =
  consoleContracts["analytics.period"].request.safeExtend(projectScope);
/**
 * A page of 50 records. A query string sends `offset` as a string, and its
 * Console contract decodes it; the service gets the number.
 */
const page = z.strictObject({
  ...projectScope,
  offset: z.int().min(0).default(0),
});
const pageSize = 50;
const journeyPage = page.extend({
  referralId: referralIdentifierSchema.optional(),
  beforeId: referralIdentifierSchema.optional(),
});
const snapshot = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
const activeReferral = sql`not exists (
  select 1 from ${schema.referralVoid} v
  where v.project_id = ${schema.referral.projectId} and v.referral_id = ${schema.referral.id})`;
/** The participant preview. The filtered lists continue from its last ID. */
const newestLimit = 100;
const eventPage = consoleContracts["events.getAll"].request
  .omit({ offset: true })
  .safeExtend(page.shape);
const referralPage = consoleContracts["referrals.getAll"].request
  .omit({ offset: true })
  .safeExtend(page.shape);
/** A page of Purchases, reward evaluations, or reward adjustments. */
const factPageSize = 100;
/** The participants of purchase totals; the Console contract decodes the list. */
const purchaseTotalsInput = z.strictObject({
  ...projectScope,
  participantIds: z.array(referralIdentifierSchema).min(1).max(100),
});

/**
 * The scope of a history page, strictly older than its last (time, ID).
 * Use the same filter for the boundary and the rows. As in widget activity,
 * keep PostgreSQL's microseconds: a JavaScript Date would lose them.
 */
export async function historyScope(
  tx: Transaction,
  table:
    | typeof schema.event
    | typeof schema.referral
    | typeof schema.purchase
    | typeof schema.earnedReward
    | typeof schema.rewardEvaluation
    | typeof schema.webhookDeliveryAttempt,
  scope: SQL | undefined,
  { beforeId, offset }: { beforeId?: string; offset?: number },
) {
  if (!beforeId) return scope;
  if (offset) fail("invalid", "Use beforeId without an offset.");
  const time = "attemptedAt" in table ? table.attemptedAt : table.createdAt;
  const [boundary] = await tx
    .select({ at: sql<string>`${time}::text` })
    .from(table)
    .where(and(scope, eq(table.id, beforeId)));
  if (!boundary) fail("invalid", "The cursor is not valid.");
  return and(
    scope,
    sql`(${time}, ${table.id}) < (${boundary.at}::timestamptz, ${beforeId})`,
  );
}

const sandbox = alias(schema.project, "sandbox");

/**
 * A Workspace's Live Projects, oldest first, then by ID. Each row has
 * its Sandbox Project; a Sandbox is never a separate row.
 */
function projectPairs(db: Pick<DBType, "select">, workspaceId: string) {
  return db
    .select({
      ...getTableColumns(schema.project),
      sandbox: { id: sandbox.id, slug: sandbox.slug },
    })
    .from(schema.project)
    .innerJoin(sandbox, eq(sandbox.liveProjectId, schema.project.id))
    .where(
      and(
        eq(schema.project.workspaceId, workspaceId),
        eq(schema.project.environment, "live"),
      ),
    )
    .orderBy(asc(schema.project.createdAt), asc(schema.project.id));
}

/**
 * The default Project: the first Live Project in list order. Only
 * the Console root opens it; no operation falls back to it.
 */
export async function defaultProject(
  db: Pick<DBType, "select">,
  workspaceId: string,
) {
  const [first] = await projectPairs(db, workspaceId).limit(1);
  return first;
}

/**
 * The Project with this ID, only when it belongs to the Workspace. The Console
 * guard finds the Project of a route with it. An unknown ID and an ID of
 * another Workspace both find nothing.
 */
export function workspaceProject(
  db: Pick<DBType, "query">,
  workspaceId: string,
  projectId: string,
) {
  return db.query.project.findFirst({
    where: and(
      eq(schema.project.workspaceId, workspaceId),
      eq(schema.project.id, projectId),
    ),
  });
}

/**
 * `listProjects` and `getProject` show both Projects of a pair. Only a Console
 * user reaches both. An API key reaches only the Projects of
 * its environment, so it and a system principal get `not_found`.
 */
function pairReader(principal: Principal) {
  if (principal.kind !== "user") fail("not_found", "Project not found.");
}

/** `project.getAll`: the principal's Live Projects with their Sandbox, in `defaultProject` order. */
export function listProjects(principal: Principal, input: unknown) {
  return workspaceOperation(
    consoleContracts["project.getAll"].request,
    principal,
    input,
    (tx) => {
      pairReader(principal);
      return projectPairs(tx, principal.workspaceId);
    },
  );
}

/**
 * The ID of the other Project of a pair: a Live Project's Sandbox, or a
 * Sandbox's Live Project. The database requires both.
 */
async function counterpartId(
  tx: Transaction,
  project: typeof schema.project.$inferSelect,
) {
  const [counterpart] = await tx
    .select({ id: schema.project.id })
    .from(schema.project)
    .where(
      and(
        eq(schema.project.workspaceId, project.workspaceId),
        project.liveProjectId === null
          ? eq(schema.project.liveProjectId, project.id)
          : eq(schema.project.id, project.liveProjectId),
      ),
    );
  if (!counterpart) throw new Error("A Project pair is incomplete.");
  return counterpart.id;
}

/** Read the directory of the URL Workspace, independent of the session's active one. */
export function workspaceTeam(principal: Principal, input: unknown) {
  const request = consoleContracts["workspace.team"].request;
  return workspaceOperation(request.extend({
    limit: request.shape.limit.unwrap().out.default(50),
    offset: request.shape.offset.unwrap().out.default(0),
  }), principal, input, async (tx, { userId, offset, limit }) => {
    if (principal.kind !== "user") fail("forbidden", "Sign in to continue.");
    const { workspaceMember: member, user } = schema;
    const scope = eq(member.workspaceId, principal.workspaceId);
    const [actor] = await tx.select({ role: member.role }).from(member)
      .where(and(scope, eq(member.userId, principal.id))).for("share");
    if (!actor) fail("not_found", "Workspace not found.");
    const role = consoleContracts["workspace.team"].response.shape.currentUserRole;
    const current = role.safeParse(actor.role);
    if (!current.success) fail("forbidden", "Unsupported Workspace role.");
    const [counts] = await tx.select({
      total: count(),
      admins: sql<number>`count(*) filter (where ${member.role} = 'admin')::int`,
      owners: sql<number>`count(*) filter (where ${member.role} = 'owner')::int`,
    }).from(member).where(scope);
    const members = await tx.select({
      memberId: member.id, userId: member.userId, name: user.name, email: user.email,
      avatar: user.image, role: member.role, joinedAt: member.createdAt,
    }).from(member).innerJoin(user, eq(member.userId, user.id))
      .where(and(scope, userId ? eq(member.userId, userId) : undefined))
      .orderBy(asc(member.createdAt), asc(member.id)).limit(limit).offset(offset);
    if (userId && !members.length) fail("not_found", "Member not found.");
    return {
      counts: counts!, currentUserId: principal.id, currentUserRole: current.data,
      members: members.map(row => ({ ...row, role: role.parse(row.role), isCurrentUser: row.userId === principal.id })),
    };
  });
}
/** `project.get`: the Project, Live or Sandbox, with the slug of the other Project of its pair. */
export function getProject(principal: Principal, input: unknown) {
  return operation(projectOnly, principal, input, async (tx, body) => {
    pairReader(principal);
    const policy = partnerSchema.projectPolicy;
    const admitted = await partnerInstalled(tx)
      ? exists(tx.select({ id: policy.projectId }).from(policy).where(eq(policy.projectId, body.projectId)))
      : sql`false`;
    const [row] = await tx
      .select({ project: schema.project, admitted })
      .from(schema.project)
      .where(eq(schema.project.id, body.projectId));
    if (!row) fail("not_found", "Project not found.");
    return { ...row.project, counterpartId: await counterpartId(tx, row.project),
      ...(row.admitted === true && { partnerPrograms: true as const }) };
  });
}

/**
 * `project.update`: the Project's name, URL, or brand. The two Projects of a
 * pair share one name and brand, so a change applies to both in this
 * transaction; each keeps its own URL. It is open to every member of the
 * Workspace.
 */
export function updateProject(principal: Principal, input: unknown) {
  return operation(
    projectUpdate,
    principal,
    input,
    async (tx, { projectId, ...fields }) => {
      if (Object.values(fields).every((value) => value === undefined))
        fail("invalid", "Give at least one field to change.");
      const { name, url, logo, logoDark, icon, brandColor } = fields;
      if (url === null) await assertWebsiteRemovable(tx, projectId);
      const updatedAt = new Date();
      const [project] = await tx
        .update(schema.project)
        .set({ name, url, logo, logoDark, icon, brandColor, updatedAt })
        .where(eq(schema.project.id, projectId))
        .returning();
      if (!project) fail("not_found", "Project not found.");
      // The pair shares its name and brand; each keeps its
      // own URL.
      const shared = { name, logo, logoDark, icon, brandColor };
      if (Object.values(shared).some((value) => value !== undefined))
        await tx
          .update(schema.project)
          .set({ ...shared, updatedAt })
          .where(eq(schema.project.id, await counterpartId(tx, project)));
      return project;
    },
  );
}

/**
 * `project.updateMobileApp`: the Project's app and whether the landing script
 * sends a phone on a referral arrival to its store. Each
 * Project keeps its own, so a Sandbox can name a test build.
 */
export function updateProjectMobileApp(principal: Principal, input: unknown) {
  return operation(
    mobileAppUpdate,
    principal,
    input,
    async (tx, { projectId, ...app }) => {
      const [project] = await tx
        .update(schema.project)
        .set({ ...app, updatedAt: new Date() })
        .where(eq(schema.project.id, projectId))
        .returning();
      if (!project) fail("not_found", "Project not found.");
      return project;
    },
  );
}

/**
 * `project.updateQualifyingEventTypes`: the event types whose first fact with
 * an eligible touch creates a referral. Intake stores whether
 * each fact qualifies, so a fact that arrives after the change uses the new
 * list, and a fact that arrived before keeps the list of its arrival.
 */
export function updateQualifyingEventTypes(
  principal: Principal,
  input: unknown,
) {
  return operation(
    qualifyingUpdate,
    principal,
    input,
    async (tx, { projectId, qualifyingEventTypes }) => {
      const [project] = await tx
        .update(schema.project)
        .set({ qualifyingEventTypes, updatedAt: new Date() })
        .where(eq(schema.project.id, projectId))
        .returning();
      if (!project) fail("not_found", "Project not found.");
      return project;
    },
  );
}

/** `projectSecrets.get`: the Project's client ID and client secret. */
export function getProjectSecrets(principal: Principal, input: unknown) {
  return operation(projectOnly, principal, input, async (tx, body) => {
    const [secrets] = await tx
      .select({
        clientId: schema.projectSecrets.clientId,
        clientSecret: schema.projectSecrets.clientSecret,
      })
      .from(schema.projectSecrets)
      .where(eq(schema.projectSecrets.projectId, body.projectId))
      .limit(1);
    if (!secrets) fail("not_found", "No secrets found for this project");
    return secrets;
  });
}

/** `program.getById`. */
export function getProgram(principal: Principal, input: unknown) {
  return operation(byId, principal, input, async (tx, body) => {
    const [program] = await tx
      .select()
      .from(schema.program)
      .where(
        and(
          eq(schema.program.projectId, body.projectId),
          eq(schema.program.id, body.id),
        ),
      );
    if (!program) fail("not_found", "Program not found.");
    return program;
  });
}

/** `program.getAll`: the Programs, oldest first, with their enrollment and referral counts. */
export function listPrograms(principal: Principal, input: unknown) {
  return operation(projectOnly, principal, input, async (tx, body) => {
    const [programs, enrollmentCounts, referralCounts] = await Promise.all([
      tx
        .select()
        .from(schema.program)
        .where(eq(schema.program.projectId, body.projectId))
        .orderBy(asc(schema.program.createdAt)),
      tx
        .select({
          programId: schema.programEnrollment.programId,
          count: count(),
        })
        .from(schema.programEnrollment)
        .where(eq(schema.programEnrollment.projectId, body.projectId))
        .groupBy(schema.programEnrollment.programId),
      tx
        .select({
          programId: schema.referral.programId,
          count: count(),
        })
        .from(schema.referral)
        .where(and(eq(schema.referral.projectId, body.projectId), activeReferral))
        .groupBy(schema.referral.programId),
    ]);
    const enrollments = new Map(
      enrollmentCounts.map((row) => [row.programId, row.count]),
    );
    const referrals = new Map(
      referralCounts.map((row) => [row.programId, row.count]),
    );
    return programs.map((program) => ({
      ...program,
      enrollmentCount: enrollments.get(program.id) ?? 0,
      referralCount: referrals.get(program.id) ?? 0,
    }));
  });
}

/** A page request of `participants.getAll`, with an optional kind filter. */
const participantPage = page.extend({ kind: participantKindSchema.optional() });

/** The participant of the outer query has an enrollment, open or ended. */
const enrolled = (tx: Transaction) =>
  exists(
    tx
      .select({ id: schema.programEnrollment.id })
      .from(schema.programEnrollment)
      .where(
        and(
          eq(schema.programEnrollment.projectId, schema.participant.projectId),
          eq(schema.programEnrollment.participantId, schema.participant.id),
        ),
      ),
  );

/** A referral names the participant of the outer query as the referee. */
const referred = (tx: Transaction) =>
  exists(
    tx
      .select({ id: schema.referral.id })
      .from(schema.referral)
      .where(
        and(
          eq(schema.referral.projectId, schema.participant.projectId),
          eq(schema.referral.refereeParticipantId, schema.participant.id),
        ),
      ),
  );

/**
 * `participants.getAll`: a page of participants, of all kinds or of one kind,
 * newest first, then by ID.
 * `isReferrer` marks a participant with an enrollment, open or ended;
 * `isReferee` marks a participant that a referral names as the referee.
 */
export function listParticipants(principal: Principal, input: unknown) {
  return operation(participantPage, principal, input, (tx, body) =>
    tx
      .select({
        ...getTableColumns(schema.participant),
        isReferrer: enrolled(tx).mapWith(Boolean),
        isReferee: referred(tx).mapWith(Boolean),
      })
      .from(schema.participant)
      .where(
        and(
          eq(schema.participant.projectId, body.projectId),
          body.kind ? eq(schema.participant.kind, body.kind) : undefined,
        ),
      )
      .orderBy(desc(schema.participant.createdAt), schema.participant.id)
      .limit(pageSize)
      .offset(body.offset),
  );
}

/**
 * `participants.getById`: the participant with its enrollments, newest
 * first, its referral codes and their links, the referral that names it as
 * the referee, the 100 newest referrals that name it as the referrer, and the
 * 100 newest Events whose participant it is.
 */
export function getParticipant(principal: Principal, input: unknown) {
  return operation(byId, principal, input, async (tx, body) => {
    const [
      [participant],
      enrollments,
      refCodes,
      links,
      referredBy,
      referrals,
      events,
    ] = await Promise.all([
      tx
        .select()
        .from(schema.participant)
        .where(
          and(
            eq(schema.participant.projectId, body.projectId),
            eq(schema.participant.id, body.id),
          ),
        ),
      tx
        .select()
        .from(schema.programEnrollment)
        .where(
          and(
            eq(schema.programEnrollment.projectId, body.projectId),
            eq(schema.programEnrollment.participantId, body.id),
          ),
        )
        .orderBy(desc(schema.programEnrollment.startsAt)),
      tx
        .select()
        .from(schema.referralCode)
        .where(
          and(
            eq(schema.referralCode.projectId, body.projectId),
            eq(schema.referralCode.participantId, body.id),
          ),
        )
        .orderBy(schema.referralCode.createdAt, schema.referralCode.id),
      tx
        .select({ link: schema.referralLink })
        .from(schema.referralLink)
        .innerJoin(
          schema.referralCode,
          and(
            eq(schema.referralCode.id, schema.referralLink.refCodeId),
            eq(schema.referralCode.projectId, body.projectId),
          ),
        )
        .where(
          and(
            eq(schema.referralLink.projectId, body.projectId),
            eq(schema.referralCode.participantId, body.id),
          ),
        ),
      tx
        .select()
        .from(schema.referral)
        .where(
          and(
            eq(schema.referral.projectId, body.projectId),
            eq(schema.referral.refereeParticipantId, body.id),
          ),
        ),
      tx
        .select()
        .from(schema.referral)
        .where(
          and(
            eq(schema.referral.projectId, body.projectId),
            eq(schema.referral.referrerParticipantId, body.id),
          ),
        )
        .orderBy(desc(schema.referral.createdAt), desc(schema.referral.id))
        .limit(newestLimit),
      tx
        .select()
        .from(schema.event)
        .where(
          and(
            eq(schema.event.projectId, body.projectId),
            eq(schema.event.participantId, body.id),
          ),
        )
        .orderBy(desc(schema.event.createdAt), desc(schema.event.id))
        .limit(newestLimit),
    ]);
    if (!participant) fail("not_found", "Participant not found.");
    return {
      participant,
      enrollments,
      refCodes,
      links: links.map((row) => row.link),
      // referral_referee_unique allows one referral for each referee.
      ...(await withReferralVoids(tx, body.projectId, [
        ...referredBy,
        ...referrals,
      ]).then((rows) => ({
        referredBy: rows.slice(0, referredBy.length)[0] ?? null,
        referrals: rows.slice(referredBy.length),
      }))),
      events,
    };
  });
}

/**
 * `referrers.getAll`: a page of the participants that have an enrollment,
 * open or ended, newest first, then by ID.
 */
export function listReferrers(principal: Principal, input: unknown) {
  return operation(page, principal, input, (tx, body) =>
    tx
      .select()
      .from(schema.participant)
      .where(
        and(eq(schema.participant.projectId, body.projectId), enrolled(tx)),
      )
      .orderBy(desc(schema.participant.createdAt), schema.participant.id)
      .limit(pageSize)
      .offset(body.offset),
  );
}

/** Shared with purchaseTotals: one sum per buyer, currency and exponent. */
function buyerTotals(tx: Transaction, projectId: string, ids: string[]) {
  const p = schema.purchase;
  return tx.select({
    participantId: p.participantId,
    currency: p.currency,
    currencyExponent: p.currencyExponent,
    purchases: count(),
    sum: sql<string>`sum(${p.paidAmountMinor})::text`,
  }).from(p)
    .where(and(eq(p.projectId, projectId), inArray(p.participantId, ids)))
    .groupBy(p.participantId, p.currency, p.currencyExponent)
    .orderBy(p.currency, p.currencyExponent);
}

type ReferralFacts = NonNullable<ConsoleResponse<"referrals.getAll">[number]["facts"]>;

// Do not include names, purchases or rewards in the key's referral catalog.
// Only resolve the people on the visible page, without a project-wide window.
async function referralFacts(
  tx: Transaction, projectId: string, rows: (typeof schema.referral.$inferSelect)[],
) {
  const buyers = rows.map((row) => row.refereeParticipantId);
  const p = schema.participant;
  const people = await tx.select({
    id: p.id, name: p.name, email: p.email, externalId: p.externalId, kind: p.kind,
    covered: sql<boolean>`${await coveredBuyer(tx, projectId, sql`participant.id`)}`,
  }).from(p).where(and(eq(p.projectId, projectId),
    inArray(p.id, [...buyers, ...rows.map((row) => row.referrerParticipantId)])));
  const byId = new Map(people.map(({ covered, ...person }) => [person.id, { person, covered }]));
  const facts = new Map<string, ReferralFacts>();
  for (const row of rows) {
    const referee = byId.get(row.refereeParticipantId)!;
    facts.set(row.refereeParticipantId, {
      referee: referee.person, referrer: byId.get(row.referrerParticipantId)!.person,
      known: referee.covered, revenue: [], purchaseCount: 0, rewards: [],
    });
  }
  for (const row of await buyerTotals(tx, projectId, buyers)) {
    const buyer = facts.get(row.participantId)!;
    buyer.known = true;
    buyer.purchaseCount += row.purchases;
    buyer.revenue.push({ currency: row.currency, exponent: row.currencyExponent, amount: BigInt(row.sum) });
  }
  const rewards = await tx.execute<{
    buyer: string; referrer: boolean; voided: boolean; count: number;
    benefitKind: ReferralFacts["rewards"][number]["benefitKind"];
    typedBenefitSnapshot: Record<string, unknown> | null;
    currency: string | null; exponent: number | null; amount: string | null;
  }>(sql`
    select e.participant_id as buyer, e.beneficiary_role = 'referrer' as referrer,
      v.id is not null as voided, e.benefit_kind as "benefitKind",
      e.typed_benefit_snapshot as "typedBenefitSnapshot", e.currency, e.currency_exponent as exponent,
      count(*)::int as count, sum(e.net)::text as amount
    from (select *, ${adjustedAmountSql} as net from ${schema.earnedReward}
      where project_id = ${projectId} and ${inArray(schema.earnedReward.participantId, buyers)}
        and beneficiary_role <> 'subject') e
    join ${schema.referral} r on r.project_id = e.project_id and r.program_id = e.program_id
      and r.referee_participant_id = e.participant_id
    left join ${schema.rewardVoid} v on v.project_id = e.project_id and v.reward_id = e.id
    group by 1,2,3,4,5,6,7`);
  for (const { buyer, amount, ...reward } of rewards)
    facts.get(buyer)!.rewards.push({ ...reward, amount: amount === null ? null : BigInt(amount) });
  return facts;
}

/** `referrals.getAll`: a page of referrals, newest first, then by ID. */
export function listReferrals(principal: Principal, input: unknown, includeFacts = true) {
  return operation(referralPage, principal, input, async (tx, body) => {
    const r = schema.referral;
    const referrer = body.referrerParticipantId;
    if (body.beforeId && !referrer)
      fail("invalid", "Give referrerParticipantId with beforeId.");
    const scope = and(
      eq(r.projectId, body.projectId),
      referrer ? eq(r.referrerParticipantId, referrer) : undefined,
    );
    const rows = await tx
      .select()
      .from(r)
      .where(await historyScope(tx, r, scope, body))
      .orderBy(desc(r.createdAt), referrer ? desc(r.id) : r.id)
      .limit(pageSize)
      .offset(body.offset);
    const history: ConsoleResponse<"referrals.getAll"> = await withReferralVoids(tx, body.projectId, rows);
    if (!includeFacts || !rows.length || principal.kind !== "user" || referrer) return history;
    const facts = await referralFacts(tx, body.projectId, rows);
    return history.map((row) => ({ ...row, facts: facts.get(row.refereeParticipantId) }));
  }, snapshot);
}

/** `referrals.getById`. */
export function getReferral(principal: Principal, input: unknown) {
  return operation(byId, principal, input, async (tx, body) => {
    const [referral] = await tx
      .select()
      .from(schema.referral)
      .where(
        and(
          eq(schema.referral.projectId, body.projectId),
          eq(schema.referral.id, body.id),
        ),
      );
    if (!referral) fail("not_found", "Referral not found.");
    const [withVoid] = await withReferralVoids(tx, body.projectId, [referral]);
    if (!withVoid) throw new Error("The referral read returned no row.");
    return withVoid;
  });
}

/** `events.getAll`: a page of Events, newest first, then by ID. */
export function listEvents(principal: Principal, input: unknown) {
  return operation(eventPage, principal, input, async (tx, body) => {
    const e = schema.event;
    if (body.beforeId && !body.participantId)
      fail("invalid", "Give participantId with beforeId.");
    const scope = and(
      eq(e.projectId, body.projectId),
      body.participantId ? eq(e.participantId, body.participantId) : undefined,
    );
    return tx
      .select()
      .from(e)
      .where(await historyScope(tx, e, scope, body))
      .orderBy(desc(e.createdAt), body.participantId ? desc(e.id) : e.id)
      .limit(pageSize)
      .offset(body.offset);
  });
}

/** `events.getById`. */
export function getEvent(principal: Principal, input: unknown) {
  return operation(byId, principal, input, async (tx, body) => {
    const [event] = await tx
      .select()
      .from(schema.event)
      .where(
        and(
          eq(schema.event.projectId, body.projectId),
          eq(schema.event.id, body.id),
        ),
      );
    if (!event) fail("not_found", "Event not found.");
    return event;
  });
}

/** Only expanded Console journeys can scope a history page to a referral. */
async function journeyScope(
  tx: Transaction, principal: Principal, table: typeof schema.purchase | typeof schema.earnedReward,
  body: z.output<typeof journeyPage>,
) {
  const scope = eq(table.projectId, body.projectId);
  if (!body.referralId) {
    if (body.beforeId) fail("invalid", "Give referralId with beforeId.");
    return scope;
  }
  if (principal.kind !== "user") fail("not_found", "Referral not found.");
  const r = schema.referral;
  const [referral] = await tx.select({ buyer: r.refereeParticipantId, program: r.programId })
    .from(r).where(and(eq(r.id, body.referralId), eq(r.projectId, body.projectId)));
  if (!referral) fail("not_found", "Referral not found.");
  return historyScope(tx, table, and(
    scope, eq(table.participantId, referral.buyer),
    "programId" in table ? eq(table.programId, referral.program) : undefined,
  ), body);
}

/** `events.purchases`: a page of 100 Purchases, newest first, then by ID. */
export function listPurchases(principal: Principal, input: unknown) {
  return operation(journeyPage, principal, input, async (tx, body) => {
    const p = schema.purchase;
    return tx.select().from(p)
      .where(await journeyScope(tx, principal, p, body))
      .orderBy(desc(p.createdAt), body.referralId ? desc(p.id) : p.id)
      .limit(factPageSize)
      .offset(body.offset);
  });
}

/**
 * `events.purchaseTotals`: for each named participant of the Project, the
 * totals of all its purchases, and of all purchases of the referees of its
 * referrals as the referrer. Money adds up only within a currency.
 */
export function listPurchaseTotals(principal: Principal, input: unknown) {
  return operation(purchaseTotalsInput, principal, input, async (tx, body) => {
    const ids = body.participantIds;
    const p = schema.purchase;
    const r = schema.referral;
    const sum = sql<string>`sum(${p.paidAmountMinor})::text`;
    const purchases = sql<number>`count(${p.id})`.mapWith(Number);
    const covered = principal.kind === "user"
      ? await coveredBuyer(tx, body.projectId, sql`participant.id`)
      : sql`false`;
    // A repeat buyer contributes only one conversion, regardless of currency.
    const paid = tx.select({ id: p.id }).from(p)
      .where(and(eq(p.projectId, r.projectId), eq(p.participantId, r.refereeParticipantId)))
      .limit(1).as("paid");
    const [participants, own, referred, referrals] = await Promise.all([
      tx
        .select({ id: schema.participant.id, covered: sql<boolean>`${covered}` })
        .from(schema.participant)
        .where(
          and(
            eq(schema.participant.projectId, body.projectId),
            inArray(schema.participant.id, ids),
          ),
        ),
      buyerTotals(tx, body.projectId, ids),
      tx
        .select({
          participantId: r.referrerParticipantId,
          currency: p.currency,
          currencyExponent: p.currencyExponent,
          purchases,
          sum,
        })
        .from(r)
        .innerJoin(
          p,
          and(
            eq(p.projectId, r.projectId),
            eq(p.participantId, r.refereeParticipantId),
          ),
        )
        .where(
          and(
            eq(r.projectId, body.projectId),
            inArray(r.referrerParticipantId, ids),
            activeReferral,
          ),
        )
        .groupBy(r.referrerParticipantId, p.currency, p.currencyExponent)
        .orderBy(p.currency),
      tx
        .select({
          participantId: r.referrerParticipantId,
          referrals: count(),
          paid: count(paid.id),
          known: sql<number>`count(*) filter (where ${paid.id} is not null or ${covered})`.mapWith(Number),
        })
        .from(r)
        .innerJoin(schema.participant, and(
          eq(schema.participant.projectId, r.projectId),
          eq(schema.participant.id, r.refereeParticipantId),
        ))
        .leftJoinLateral(paid, sql`true`)
        .where(
          and(
            eq(r.projectId, body.projectId),
            inArray(r.referrerParticipantId, ids),
            activeReferral,
          ),
        )
        .groupBy(r.referrerParticipantId),
    ]);
    const coverage = new Map(participants.map((row) => [row.id, row.covered]));
    const byParticipant = <Row extends { participantId: string }>(
      rows: Row[],
    ) => {
      const groups = new Map<string, Row[]>();
      for (const row of rows)
        groups.set(row.participantId, [
          ...(groups.get(row.participantId) ?? []),
          row,
        ]);
      return groups;
    };
    const ownBy = byParticipant(own);
    const referredBy = byParticipant(referred);
    const referralsBy = new Map(
      referrals.map((row) => [row.participantId, row]),
    );
    const totalsOf = (rows: typeof own = []) => ({
      count: rows.reduce((sum, row) => sum + row.purchases, 0),
      money: rows.map((row) => ({
        currency: row.currency,
        currencyExponent: row.currencyExponent,
        amountMinor: BigInt(row.sum),
      })),
    });
    return [...new Set(ids)]
      .filter((id) => coverage.has(id))
      .map((id) => {
        const mine = totalsOf(ownBy.get(id));
        const theirs = totalsOf(referredBy.get(id));
        const made = referralsBy.get(id);
        return {
          participantId: id,
          purchaseCount: mine.count,
          ...(principal.kind === "user" && {
            known: mine.count > 0 || coverage.get(id)!,
            knownReferralCount: made?.known ?? 0,
          }),
          paid: mine.money,
          referralCount: made?.referrals ?? 0,
          paidReferralCount: made?.paid ?? 0,
          referredPurchaseCount: theirs.count,
          referredPaid: theirs.money,
        };
      });
  }, snapshot);
}

/** `rewards.evaluations`: a page of 100 reward evaluations, newest first. */
export function listRewardEvaluations(principal: Principal, input: unknown) {
  return operation(page, principal, input, (tx, body) =>
    tx
      .select()
      .from(schema.rewardEvaluation)
      .where(eq(schema.rewardEvaluation.projectId, body.projectId))
      .orderBy(
        desc(schema.rewardEvaluation.createdAt),
        schema.rewardEvaluation.id,
      )
      .limit(factPageSize)
      .offset(body.offset),
  );
}

/** `rewards.adjustments`: a page of 100 reward adjustments, newest first. */
export function listRewardAdjustments(principal: Principal, input: unknown) {
  return operation(page, principal, input, (tx, body) =>
    tx
      .select()
      .from(schema.rewardAdjustment)
      .where(eq(schema.rewardAdjustment.projectId, body.projectId))
      .orderBy(
        desc(schema.rewardAdjustment.createdAt),
        schema.rewardAdjustment.id,
      )
      .limit(factPageSize)
      .offset(body.offset),
  );
}

/**
 * The custom rewards of a Program by unit, with the unit's
 * current names. Units never add up with each other; a voided Reward counts
 * only in `voidedQuantity`.
 */
function customTotals(tx: Transaction, projectId: string, programId: string) {
  const reward = rewardLedger(
    tx,
    projectId,
    and(
      eq(schema.earnedReward.programId, programId),
      eq(schema.earnedReward.benefitKind, "custom"),
    ),
  ).as("reward");
  const unit = schema.customUnit;
  const quantity = sql`(${reward.typedBenefitSnapshot}->>'quantity')::bigint`;
  const voided = sql`${reward.fulfillmentStatus} IN ('cancelled', 'revocation_pending', 'revoked')`;
  const total = (filter: SQL) =>
    sql<number>`coalesce(sum(${quantity}) FILTER (WHERE ${filter}), 0)`.mapWith(
      Number,
    );
  return tx
    .select({
      customUnitId: unit.id,
      unitKey: unit.key,
      name: unit.name,
      namePlural: unit.namePlural,
      rewardCount: sql<number>`count(*) FILTER (WHERE NOT ${voided})`.mapWith(
        Number,
      ),
      earnedQuantity: total(sql`NOT ${voided}`),
      fulfilledQuantity: total(sql`${reward.fulfillmentStatus} = 'fulfilled'`),
      pendingQuantity: total(sql`${reward.fulfillmentStatus} = 'pending'`),
      voidedQuantity: total(voided),
    })
    .from(reward)
    .innerJoin(
      unit,
      and(
        eq(unit.projectId, projectId),
        eq(unit.id, sql`${reward.typedBenefitSnapshot}->>'customUnitId'`),
      ),
    )
    .groupBy(unit.id)
    .orderBy(asc(unit.createdAt), asc(unit.id));
}

/** `rewards.getAll`: a page of `rewardLedger` rows, newest first, then by ID. */
export function listRewards(principal: Principal, input: unknown) {
  return operation(journeyPage, principal, input, async (tx, body) => {
    const e = schema.earnedReward;
    return rewardLedger(tx, body.projectId, await journeyScope(tx, principal, e, body))
      .orderBy(desc(e.createdAt), body.referralId ? desc(e.id) : e.id)
      .limit(pageSize)
      .offset(body.offset);
  });
}

/** Read a reward and its supporting facts from the same ledger snapshot. */
export function getReward(principal: Principal, input: unknown) {
  return operation(byId, principal, input, async (tx, body): Promise<ConsoleResponse<"rewards.getById">> => {
    const [reward] = await rewardLedger(
      tx,
      body.projectId,
      eq(schema.earnedReward.id, body.id),
    );
    if (!reward) fail("not_found", "Reward not found.");
    if (principal.kind !== "user") return reward;
    if (!reward.purchaseId)
      return { ...reward, history: { purchase: null, adjustments: [], adjustmentsComplete: true } };

    const p = schema.purchase;
    const a = schema.rewardAdjustment;
    const [purchase] = await tx.select().from(p).where(and(
      eq(p.projectId, body.projectId), eq(p.id, reward.purchaseId),
      eq(p.participantId, reward.participantId),
    ));
    if (!purchase) throw new Error("Missing reward purchase.");
    const adjustments = await tx.select().from(a).where(and(
      eq(a.projectId, body.projectId), eq(a.rewardId, reward.id), eq(a.purchaseId, purchase.id),
    )).orderBy(desc(a.createdAt), a.id).limit(factPageSize + 1);
    const adjustmentsComplete = adjustments.length <= factPageSize;
    if (!adjustmentsComplete) adjustments.pop();
    return { ...reward, history: { purchase, adjustments, adjustmentsComplete } };
  }, snapshot);
}

/** `benefitRules.getByProgram`: the Program's benefit rules, oldest first. */
export function listBenefitRules(principal: Principal, input: unknown) {
  return operation(byProgram, principal, input, (tx, body) =>
    tx
      .select()
      .from(schema.benefitRule)
      .where(
        and(
          eq(schema.benefitRule.projectId, body.projectId),
          eq(schema.benefitRule.programId, body.programId),
        ),
      )
      .orderBy(schema.benefitRule.createdAt),
  );
}

/**
 * `benefitRules.terms`: the terms versions of a benefit rule, newest first.
 */
export function listRewardTerms(principal: Principal, input: unknown) {
  return operation(byRule, principal, input, async (tx, body) => {
    const terms = schema.rewardTermsVersion;
    const unit = schema.customUnit;
    // A custom reward names its unit, with the unit's current names,
    // so a client needs no second read to show it.
    const rows = await tx
      .select({
        terms,
        unit: { key: unit.key, name: unit.name, namePlural: unit.namePlural },
      })
      .from(terms)
      .leftJoin(
        unit,
        and(
          eq(unit.projectId, terms.projectId),
          eq(unit.id, terms.customUnitId),
        ),
      )
      .where(
        and(eq(terms.projectId, body.projectId), eq(terms.ruleId, body.ruleId)),
      )
      .orderBy(desc(terms.version));
    return rows.map((row) => ({ ...row.terms, unit: row.unit }));
  });
}

/**
 * `search.global`: up to 5 participants whose ID, external ID, name, or email
 * contains the query, and up to 5 Programs whose name contains it. A blank
 * query matches nothing. The Console matches its own settings pages.
 */
export function searchProject(principal: Principal, input: unknown) {
  return operation(searchQuery, principal, input, async (tx, { projectId, query }) => {
    if (!query.trim()) return { participants: [], programs: [] };
    const { participants, programs } = await projectMatches(tx, projectId, query.trim(), false);
    return { participants, programs: programs.map(({ id, name }) => ({ id, name })) };
  });
}

export function searchPartnerProject(principal: Principal, input: unknown) {
  return operation(partnerSearchQuery, principal, input, (tx, { projectId, query }) =>
    projectMatches(tx, projectId, query, true));
}

async function projectMatches(tx: Transaction, projectId: string, query: string, extended: boolean) {
  const { participant: person, program, referralCode } = schema;
  const literal = query.replace(/[\\%_]/g, "\\$&");
  const pattern = `%${literal}%`;
  const withPartner = extended && await partnerInstalled(tx);
  const hasCode = (table: typeof referralCode | typeof partnerSchema.code, match: string) =>
    exists(tx.select({ id: table.id }).from(table).where(and(
      eq(table.projectId, person.projectId), eq(table.participantId, person.id), ilike(table.code, match),
    )));
  const matches = (match: string) => or(
    ilike(person.id, match), ilike(person.externalId, match),
    ilike(person.name, match), ilike(person.email, match),
    extended ? hasCode(referralCode, match) : undefined,
    withPartner ? hasCode(partnerSchema.code, match) : undefined,
  );
  const participants = await tx.select({
    id: person.id, kind: person.kind, externalId: person.externalId, name: person.name, email: person.email,
  }).from(person).where(and(eq(person.projectId, projectId), matches(pattern)))
    .orderBy(sql`coalesce(${matches(literal)}, false) DESC`, asc(person.id)).limit(5);

  // The same ID can legitimately name two different programs. Do not join the
  // catalogs to people: a participant can have several matching codes.
  const catalog = tx.select({ id: program.id, name: program.name,
    source: sql<"core" | "partner">`'core'::text`.as("source"),
  }).from(program).where(and(eq(program.projectId, projectId), ilike(program.name, pattern)));
  if (withPartner) {
    const partner = partnerSchema.program;
    catalog.unionAll(tx.select({ id: partner.id, name: partner.name,
      source: sql<"core" | "partner">`'partner'::text`.as("source"),
    }).from(partner).where(and(eq(partner.projectId, projectId), ilike(partner.name, pattern))));
  }
  const both = catalog.as("catalog");
  const programs = await tx.select().from(both)
    .orderBy(desc(ilike(both.name, literal)), asc(both.id), asc(both.source)).limit(5);
  return { participants, programs };
}

/** `analytics.period`: grouped native facts in a single read-only snapshot. */
export function getAnalyticsPeriod(principal: Principal, input: unknown) {
  return operation(
    analyticsPeriod,
    principal, input, (tx, body) => {
      if (principal.kind !== "user") fail("not_found", "Project not found.");
      return periodFacts(tx, body);
    }, snapshot,
  );
}

/**
 * `analytics.summary`: the Program's enrollments, referrals, and earned
 * Rewards. A voided referral or Reward is not counted.
 */
export function getProgramSummary(principal: Principal, input: unknown) {
  return operation(
    programSummary,
    principal,
    input,
    async (tx, { projectId, programId }) => {
      const [program] = await tx
        .select({ id: schema.program.id })
        .from(schema.program)
        .where(
          and(
            eq(schema.program.projectId, projectId),
            eq(schema.program.id, programId),
          ),
        );
      if (!program) fail("not_found", "Program not found.");
      const [[enrollments], [referrals], [rewards], units] = await Promise.all([
        tx
          .select({ count: count() })
          .from(schema.programEnrollment)
          .where(
            and(
              eq(schema.programEnrollment.projectId, projectId),
              eq(schema.programEnrollment.programId, programId),
            ),
          ),
        tx
          .select({ count: count() })
          .from(schema.referral)
          .leftJoin(
            schema.referralVoid,
            and(
              eq(schema.referralVoid.projectId, schema.referral.projectId),
              eq(schema.referralVoid.referralId, schema.referral.id),
            ),
          )
          .where(
            and(
              eq(schema.referral.projectId, projectId),
              eq(schema.referral.programId, programId),
              isNull(schema.referralVoid.id),
            ),
          ),
        tx
          .select({ count: count() })
          .from(
            rewardLedger(
              tx,
              projectId,
              and(
                eq(schema.earnedReward.programId, programId),
                isNull(schema.rewardVoid.id),
              ),
            ).as("reward"),
          ),
        customTotals(tx, projectId, programId),
      ]);
      return {
        enrollments: enrollments?.count ?? 0,
        referrals: referrals?.count ?? 0,
        earnedRewards: rewards?.count ?? 0,
        customTotals: units,
      };
    },
  );
}
