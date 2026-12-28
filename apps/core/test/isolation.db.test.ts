import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { drizzle } from "drizzle-orm/postgres-js";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  appsV1Prefix,
  portalRoutes,
  consoleContracts,
  type ConsoleOperation,
  type ConsoleResponse,
} from "@refref/api-contracts/apps/v1";
import { partnerSchema as partner, schema, type DBType } from "@refref/coredb";
import { publishFixture } from "../../../packages/referral/test/partner-portal-fixture.js";
import { requestPayout } from "../../../packages/referral/src/partner/payouts.js";
import { defaultProject, intakeEvent } from "@refref/referral";
import { defaultWidgetConfig } from "@refref/types";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import {
  createTenantWorld,
  migratedDatabase,
  tableChecksums,
  type TenantWorld,
} from "../../../packages/coredb/test/tenant-world.js";
import {
  accepted,
  seedTenantFacts,
  type TenantProjectFacts,
} from "../../../packages/referral/test/tenant-facts.js";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest, consoleRouteTable } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

const appOrigin = "http://app.test";
let cluster: Awaited<ReturnType<typeof startPostgres>> | undefined;
let sql: ReturnType<Awaited<ReturnType<typeof startPostgres>>["connect"]>;
let db: DBType;
let world: TenantWorld;
let app: FastifyInstance;
let ids: Record<"p1" | "p2" | "p3", Ids>;

type Ids = TenantProjectFacts & {
  /**
   * A draft referral Program with an enabled referrer rule, which the role
   * checks publish, pause, resume, and end.
   */
  draftProgramId: string;
  partnerCodeId: string;
  partnerParticipantId: string;
  payeeId: string;
  partnerTermsId: string;
  partnerFingerprint: string;
  claimId: string;
  rejectId: string;
  purchaseId: string;
  attemptId: string;
  evaluationId: string;
};

// Native purchase history and partner-only ingress must not share a Project.
// The paired empty Sandbox is a real sibling, not a bypass of the policy guard.
function targetProject(operation: ConsoleOperation, own: Ids) {
  return operation.startsWith("partner.") ? own.sandboxProjectId : own.projectId;
}
let memberForRole: string;

/**
 * A Console session: its user, its core session cookie, and the Workspace
 * that its requests name in the path.
 */
type Session = { userId: string; cookie: string; workspaceId: string };
/**
 * Console users with a real core session each, and the tenant-world role:
 * Workspace A's admin and member, and Workspace B's owner. `adminAB` is an
 * admin of both Workspaces, with Workspace B active.
 */
let users: Record<
  "ownerA" | "adminA" | "memberA" | "ownerB" | "adminAB",
  Session
>;
/** The request cookie header for the cookies that a response sets. */
const cookieOf = (response: LightMyRequestResponse) =>
  response.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");

/**
 * A new user signs up through core and gets `role` in the Workspace. Sign-up
 * also gives the user a personal Workspace. No Workspace is active: the
 * Console reads the Workspace from the path, not from the session.
 */
async function consoleSession(
  key: string,
  workspaceId: string,
  role: string,
): Promise<Session> {
  const signUp = await signUpVerified(app, {
    headers: { origin: appOrigin },
    payload: {
      email: `${key}@console.test`,
      password: "correct-horse-battery-staple",
      name: key,
    },
  });
  expect(signUp.statusCode, signUp.body).toBe(200);
  const { user } = signUp.json<{ user: { id: string } }>();
  const cookie = cookieOf(signUp);
  await db.insert(schema.workspaceMember).values({
    workspaceId,
    userId: user.id,
    role,
  });
  return { userId: user.id, cookie, workspaceId };
}

/** Makes `workspaceId` the session's active Workspace through Better Auth. */
async function setActive(session: Session, workspaceId: string) {
  const active = await app.inject({
    method: "POST",
    url: "/api/auth/organization/set-active",
    headers: { origin: appOrigin, cookie: session.cookie },
    payload: { organizationId: workspaceId },
  });
  expect(active.statusCode, active.body).toBe(200);
}

const isolatedTransport = {
  allowPrivateTargets: false,
  allowedOrigins: new Set([
    "https://isolation.example.com",
    "https://scoped.example.test",
    "https://role.example.test",
    "https://p1.example.com",
    "https://p2.example.com",
    "https://p3.example.com",
  ]),
  resolve: vi.fn(async () => ["93.184.216.34"]),
  send: vi.fn(async () => 204),
};
beforeAll(async () => {
  cluster = await startPostgres();
  sql = await migratedDatabase(cluster, "console");
  db = drizzle(sql, { schema });
  world = await createTenantWorld(sql);
  vi.stubEnv("PAYOUT_MANUAL_EXECUTION_NAMESPACE", "isolated-manual-account");
  const env = parseEnv({
    REFREF_MAIL_TRANSPORT: "capture",
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: "postgres://core-db@127.0.0.1:9/unused",
    CORE_URL: "http://core.test",
    APP_URL: appOrigin,
    AUTH_APP_URL: "http://auth.test",
    // No background work changes the tables between two checksums.
    REFERRAL_WORKER_ENABLED: "false",
  });
  app = await buildApp({
    sendEmail: testEmailSender,
    env: { ...env, webhookTransport: isolatedTransport },
    db,
  });
  const facts = await seedTenantFacts(db, world);
  const initial = (own: TenantProjectFacts) => ({
    ...own, draftProgramId: "", partnerCodeId: `${own.key}-partner-code`,
    partnerParticipantId: `${own.key}-partner`, partnerTermsId: "", partnerFingerprint: "",
    payeeId: `${own.key}-withdrawal`, claimId: "", rejectId: "",
    purchaseId: "", attemptId: "", evaluationId: "",
  });
  ids = { p1: initial(facts.p1), p2: initial(facts.p2), p3: initial(facts.p3) };
  for (const own of Object.values(ids)) {
    const payment = await accepted(db, intakeEvent({
      kind: "api_key", id: "history-fixture", workspaceId: own.workspaceId, environment: "live",
    }, {
      projectId: own.projectId, type: "purchase",
      participant: { kind: "individual", externalId: own.refereeExternalId },
      purchase: { resourceType: "invoice", externalResourceId: `page-${own.key}`, paidAt: new Date().toISOString(),
        currency: "USD", currencyExponent: 2, paidAmountMinor: "350", commissionableAmountMinor: "350", taxMinor: "0" },
    }));
    const [history] = await sql<{ purchase: string; attempt: string; evaluation: string }[]>`
      SELECT p.id AS purchase, a.id AS attempt, r.evaluation_id AS evaluation
        FROM purchase p, webhook_delivery_attempt a, earned_reward r
       WHERE p.event_id=${payment.eventId} AND a.delivery_id=${own.webhookDeliveryId} AND r.id=${own.earnedRewardId}
       LIMIT 1`;
    if (!history) throw new Error("Missing tenant history");
    own.purchaseId = history.purchase;
    own.attemptId = history.attempt;
    own.evaluationId = history.evaluation;
    own.draftProgramId = `${own.programId}-draft`;
    const draftRuleId = `${own.programId}-draft-rule`;
    await sql`INSERT INTO program (id, project_id, kind, name, status, config)
      SELECT ${own.draftProgramId}, project_id, 'referral', 'Draft', 'draft', config
      FROM program WHERE id = ${own.programId}`;
    await sql`INSERT INTO benefit_rule (id, project_id, program_id, program_kind, event_type, beneficiary_role, purpose, name, initial_effective_at)
      SELECT ${draftRuleId}, project_id, ${own.draftProgramId}, program_kind, event_type, beneficiary_role, purpose, name, initial_effective_at
      FROM benefit_rule WHERE id = ${own.signupRuleId}`;
    await sql`INSERT INTO reward_terms_version
      SELECT (jsonb_populate_record(NULL::reward_terms_version, to_jsonb(terms)
        || jsonb_build_object('id', ${`${draftRuleId}-terms`}::text, 'rule_id', ${draftRuleId}::text, 'program_id', ${own.draftProgramId}::text))).*
      FROM reward_terms_version terms WHERE rule_id = ${own.signupRuleId} AND version = 1`;
  }
  users = {
    ownerA: await consoleSession("owner-a", world.workspaceA, "owner"),
    adminA: await consoleSession("admin-a", world.workspaceA, "admin"),
    memberA: await consoleSession("member-a", world.workspaceA, "member"),
    ownerB: await consoleSession("owner-b", world.workspaceB, "owner"),
    adminAB: await consoleSession("admin-ab", world.workspaceA, "admin"),
  };
  await db.insert(schema.workspaceMember).values({
    workspaceId: world.workspaceB,
    userId: users.adminAB.userId,
    role: "admin",
  });
  await setActive(users.adminAB, world.workspaceB);
  const target = await consoleSession("role-target", world.workspaceA, "member");
  await db.insert(partner.eventDefinition).values({ id: "known-signup", type: "signup", name: "Imported signup" });
  const [member] = await sql`SELECT id FROM workspace_member WHERE workspace_id=${world.workspaceA} AND user_id=${target.userId}`;
  memberForRole = member!.id as string;
  for (const own of Object.values(ids)) {
    const { sandboxProjectId: projectId, programId, partnerParticipantId: participantId } = own;
    const publisher = own === ids.p3 ? users.ownerB : users.adminA;
    const { termsId } = await publishFixture(db, projectId, programId, publisher.userId, "imported");
    await db.insert(partner.program).values({ id: own.draftProgramId, projectId, name: "Editable", templateId: "single-sided",
      mode: "classic", status: "active" });
    await db.insert(partner.rule).values({ ...welcome, id: own.signupRuleId, projectId, programId: own.draftProgramId, origin: "custom" });
    own.partnerTermsId = termsId;
    const [review] = await sql`SELECT fingerprint FROM partner.terms WHERE id=${termsId}`;
    own.partnerFingerprint = review!.fingerprint as string;
    await db.insert(schema.participant).values({ id: participantId, projectId, kind: "individual",
      externalId: "same-verified-person", provenance: { principal: "system:seed", operation: "historical" } });
    await db.insert(partner.code).values({ id: own.partnerCodeId, projectId, programId, participantId, code: `peer${own.key}` });
    await db.insert(partner.referral).values({ id: own.referralId, projectId, programId: own.draftProgramId,
      referrerId: participantId, externalId: `incoming-${own.key}` });
    const buyer = `${own.key}-new-customer`;
    await db.insert(schema.participant).values({ id: buyer, projectId, kind: "individual",
      externalId: `incoming-${own.key}`, provenance: { principal: "system:seed", operation: "historical" } });
    await db.insert(partner.event).values({ id: own.signupEventId, projectId, programId: own.draftProgramId, referralId: own.referralId,
      participantId: buyer, definitionId: "known-signup", mode: "classic", profile: "partner", transport: "web", status: "pending",
      outcome: "processed", occurredAt: new Date("2024-01-01T00:00:00Z"), ruleSnapshot: { revision: 1, rules: [] } });
    const payee = own.payeeId;
    const userId = world.users.memberA.userId;
    await db.insert(schema.participant).values({ id: payee, projectId, kind: "individual", externalId: "withdrawal",
      provenance: { principal: "system:seed", operation: "historical" } });
    await db.insert(partner.owner).values({ projectId, participantId: payee, userId,
      verifiedBy: publisher.userId, evidence: `verified payee ${payee}` });
    await db.insert(partner.commission).values([
      { projectId, programId, participantId: payee, id: `earned-${own.key}`, currency: "RUB", amountMinor: 300n,
        type: "cash", initialStatus: "approved" },
      { projectId, programId: own.draftProgramId, participantId, id: own.earnedRewardId, eventId: own.signupEventId,
        type: "discount", currency: "RUB", amountMinor: 100n, initialStatus: "pending_disbursal" },
    ]);
    const reserve = (idempotencyKey: string) => db.transaction(tx => requestPayout(tx, userId, {
      projectId, idempotencyKey, currency: "RUB", amountMinor: "100", recipient: { name: "Fixture", details: "local bank" },
    }));
    own.claimId = (await reserve("complete")).id;
    own.rejectId = (await reserve("reject")).id;
  }
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await app.close();
  await cluster?.close();
}, 15_000);

/** Calls the Console route of `operation` as `user`, in the user's Workspace. */
const call = (
  user: Session,
  operation: ConsoleOperation,
  projectId: string | undefined,
  request?: Record<string, unknown>,
) =>
  app.inject({
    ...consoleRequest(
      operation,
      { workspaceId: user.workspaceId, projectId },
      request,
    ),
    headers: { cookie: user.cookie, origin: appOrigin, "x-refref-user": user.userId },
  });
/** `user` with requests that name `workspaceId` in the path. */
const inWorkspace = (user: Session, workspaceId: string): Session => ({
  ...user,
  workspaceId,
});

/** The response of a successful call, read with its contract. */
async function ok<Operation extends ConsoleOperation>(
  user: Session,
  operation: Operation,
  projectId: string | undefined,
  request?: Record<string, unknown>,
) {
  const response = await call(user, operation, projectId, request);
  expect(response.statusCode, `${operation}: ${response.body}`).toBe(200);
  return consoleContracts[operation].response.parse(
    response.json(),
  ) as ConsoleResponse<Operation>;
}

/** The status and error code of a refused call. */
const refusal = (response: LightMyRequestResponse) => ({
  status: response.statusCode,
  code: response.json<{ error?: { code: string } }>().error?.code,
});
const notFound = { status: 404, code: "NOT_FOUND" };

/**
 * Row count and digest of each table without the rows of one Project: its
 * `project` row and the rows with its `project_id`. A write to any other row
 * changes a digest.
 */
async function checksumsOutside(projectId: string) {
  const tables = await sql<{ name: string; scoped: boolean }[]>`
    SELECT format('%I.%I', t.schemaname, t.tablename) AS name, c.column_name IS NOT NULL AS scoped
    FROM pg_tables t LEFT JOIN information_schema.columns c
      ON c.table_schema = t.schemaname AND c.table_name = t.tablename
      AND c.column_name = 'project_id'
    WHERE t.schemaname IN ('public', 'partner')
      -- Each request counts against its request limit.
      AND t.tablename NOT IN ('request_limit', 'rate_limit')
    ORDER BY t.tablename`;
  const outside = (name: string, scoped: boolean) =>
    name === "partner.code_key"
      ? `WHERE NOT EXISTS (SELECT FROM public.referral_code c WHERE t.engine='native' AND c.project_id=$1
            AND lower(c.code COLLATE "C")=t.normalized)
          AND NOT EXISTS (SELECT FROM partner.code c WHERE t.engine='partner' AND c.project_id=$1
            AND lower(c.code COLLATE "C")=t.normalized)`
      : name === "public.project" ? "WHERE t.id <> $1"
      : scoped
        ? "WHERE t.project_id IS DISTINCT FROM $1"
        : "";
  const rows = await sql.unsafe<{ name: string; digest: string }[]>(
    tables
      .map(
        ({ name, scoped }) =>
          `SELECT '${name}' AS name, count(*) || ':' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest FROM ${name} t ${outside(name, scoped)}`,
      )
      .join(" UNION ALL "),
    [projectId],
  );
  return Object.fromEntries(rows.map((row) => [row.name, row.digest]));
}

const terms = {
  benefitKind: "cash",
  calculation: "fixed",
  fixedAmountMinor: "100",
  currency: "USD",
  currencyExponent: 2,
  changeNote: "Console isolation terms",
} as const;
const programConfig = {
  schemaVersion: 1,
  widgetConfig: defaultWidgetConfig,
  brandConfig: {
    landingPageUrl: "https://example.test/taken-over",
  },
} as const;

type Request = Record<string, unknown>;
type Entry = {
  name: string;
  operation: ConsoleOperation;
  /** The request with an ID of the `other` Project, in the Project of the route. */
  request: (other: Ids, own: Ids) => Request;
};
const entry = (
  operation: ConsoleOperation,
  request: Entry["request"],
  name: string = operation,
): Entry => ({ name, operation, request });

const period = {
  start: "2024-01-01T00:00:00Z", end: "2024-01-08T00:00:00Z",
  previousStart: "2023-12-25T00:00:00Z", previousEnd: "2024-01-01T00:00:00Z",
  grain: "day", timeZone: "UTC",
};

// Routes that answer NOT_FOUND when the ID belongs to another Project.
const directoryPage = { page: 1, pageSize: 10, direction: "desc", sort: "createdAt" };
const settlementRequests = {
  "partner.commissionDecision": (o: Ids) => ({ id: o.earnedRewardId, status: "approved" }),
  "partner.commissionDisburse": (o: Ids) => ({ id: o.earnedRewardId }),
  "partner.payoutClaim": (o: Ids) => ({ id: o.claimId }),
  "partner.payoutComplete": (o: Ids) => ({ id: o.claimId, currency: "RUB", amountMinor: "100",
    externalReference: `bank-${o.key}`, idempotencyKey: `confirmation-${o.key}`,
    paymentAndNoRefundVerified: true, completedAt: new Date().toISOString() }),
  "partner.payoutReject": (o: Ids) => ({ id: o.rejectId, reason: "Not executed", transferNotExecutedVerified: true }),
};
const partnerDetails = {
  "partner.performance": (o: Ids) => ({ programId: o.draftProgramId }),
  "partner.customer": (o: Ids) => ({ id: o.partnerParticipantId }),
  "partner.event": (o: Ids) => ({ id: o.signupEventId }),
  "partner.reward": (o: Ids) => ({ id: o.earnedRewardId }),
  "partner.breakdown": (o: Ids) => ({ programId: o.draftProgramId }),
};
const scopedEntries = (table: Record<string, (own: Ids) => Request>) =>
  Object.entries(table).map(([name, request]) => entry(name as ConsoleOperation, request));
const reads: Entry[] = [
  ...scopedEntries(partnerDetails),
  entry("partner.get", o => ({ programId: o.programId })),
  entry("partner.settings", (o) => ({ programId: o.programId })),
  entry("program.getById", (o) => ({ id: o.programId })),
  entry("program.readiness", (o) => ({ id: o.programId })),
  entry("participants.getById", (o) => ({ id: o.referrerParticipantId })),
  entry("referrals.getById", (o) => ({ id: o.referralId })),
  entry("events.getById", (o) => ({ id: o.signupEventId })),
  entry("events.diagnosis", (o) => ({ eventId: o.signupEventId })),
  entry("events.purchases", o => ({ referralId: o.referralId })),
  entry("rewards.getAll", o => ({ referralId: o.referralId })),
  entry("rewards.getById", (o) => ({ id: o.earnedRewardId })),
  entry("analytics.summary", (o) => ({ programId: o.programId })),
  entry("analytics.period", (o) => ({ ...period, programId: o.programId })),
  entry("deliverySettings.get", (o) => ({ programId: o.programId })),
];
const proof = () => ({ ownerUserId: users.memberA.userId, externalOwnershipVerified: true, evidence: "Scoped evidence" });
const review = (own: Ids) => ({ programId: own.programId, termsFingerprint: own.partnerFingerprint,
  expectedTermsId: own.partnerTermsId, confirmReviewedRules: true, body: "Reviewed publication. ".repeat(12) });
const welcome = { name: "Welcome", type: "welcome_bonus", priority: 10, isActive: true,
  config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee",
    reward: { type: "cash", unit: "fixed", amount: 5, currency: "USD" } } };
const editPartner = (o: Ids) => ({ programId: o.draftProgramId, revision: 1 });
const setup = (o: Ids) => ({ ...editPartner(o), serverTracking: true, currency: "USD", basis: "payable_amount",
  cash: { valueType: "percentage", currency: "USD", value: 10 } });
const approval = (o: Ids) => ({ ...editPartner(o), version: 1, termsFingerprint: "0".repeat(64), reviewFingerprint: "0".repeat(64),
  reviewedPeriod: { startDate: null, endDate: null }, currency: "USD", basis: "payable_amount", calculationVersion: 1,
  edgeExamplesApproved: true, ownershipPolicyVerified: true });
const ruleOrder = (o: Ids, rule: Ids) => ({ ...editPartner(o), ruleOrders: [{ ruleId: rule.signupRuleId, priority: 20 }] });
const writes: Entry[] = [
  ...scopedEntries(settlementRequests),
  entry("partner.update", o => ({ ...editPartner(o), name: "Foreign" })),
  entry("partner.configure", setup),
  entry("partner.configure", (o, own) => ({ ...setup(own), stackIds: [o.signupRuleId] }), "partner.configure stack"),
  entry("partner.configure", (o, own) => ({ ...setup(own), excludedIds: [o.signupRuleId] }), "partner.configure exclusions"),
  entry("partner.approve", approval),
  entry("partner.archive", editPartner),
  entry("partner.ruleCreate", o => ({ ...editPartner(o), ...welcome })),
  entry("partner.ruleReorder", (o, own) => ruleOrder(o, own)),
  entry("partner.ruleReorder", (o, own) => ruleOrder(own, o), "partner.ruleReorder nested ID"),
  ...(["partner.ruleUpdate", "partner.ruleToggle", "partner.ruleRemove"] as const).flatMap(op => {
    const patch = op === "partner.ruleUpdate" ? { name: "Updated" } : {};
    return [entry(op, (o, own) => ({ ...editPartner(o), id: own.signupRuleId, ...patch })),
      entry(op, (o, own) => ({ ...editPartner(own), id: o.signupRuleId, ...patch }), `${op} rule ID`)];
  }),
  entry("partner.eventCreate", o => ({ eventType: "signup", programId: o.draftProgramId })),
  entry("partner.eventCreate", o => ({ eventType: "signup", participantId: o.partnerParticipantId }), "partner.eventCreate participant"),
  entry("partner.eventCreate", o => ({ eventType: "signup", referralId: o.referralId }), "partner.eventCreate referral"),
  entry("partner.eventStatus", o => ({ id: o.signupEventId, status: "failed", reason: "Manual review" })),
  entry("partner.publish", (o, own) => ({ ...review(own), programId: o.programId })),
  entry("partner.publish", (o, own) => ({ ...review(own), expectedTermsId: o.partnerTermsId }), "partner.publish previous edition"),
  entry("partner.selfService", (o) => ({ programId: o.programId, enabled: false })),
  entry("partner.verifyOwnership", (o) => ({ ...proof(), participantId: o.partnerParticipantId })),
  entry("partner.enrollReferrer", (o) => ({ ...proof(), programId: o.programId })),
  entry("partner.setCodeActive", (o) => ({ codeId: o.partnerCodeId, isActive: false })),
  entry("program.updateName", (o) => ({ id: o.programId, name: "Taken" })),
  ...(
    [
      "program.publish",
      "program.pause",
      "program.resume",
      "program.end",
    ] as const
  ).map((operation) => entry(operation, (o) => ({ id: o.draftProgramId }))),
  entry("program.updateConfig", (o) => ({
    id: o.programId,
    config: programConfig,
  })),
  // The enroll form names the participant by the tenant's (kind, externalId)
  // in the route's Project, so only the Program ID can belong to another
  // Project. The participant is new: the refusal also rolls back its creation.
  entry("referrers.enroll", (o) => ({
    participant: { kind: "individual", externalId: "isolation-new" },
    programId: o.programId,
  })),
  // The Program actions of one participant name it by its RefRef ID.
  entry(
    "referrers.enrollById",
    (o, own) => ({
      participantId: o.referrerParticipantId,
      programId: own.programId,
    }),
    "referrers.enrollById participant",
  ),
  entry(
    "referrers.enrollById",
    (o, own) => ({
      participantId: own.refereeParticipantId,
      programId: o.programId,
    }),
    "referrers.enrollById Program",
  ),
  entry("referrers.endEnrollment", (o) => ({ enrollmentId: o.enrollmentId })),
  entry(
    "referrers.createRefCode",
    (o, own) => ({
      participantId: o.referrerParticipantId,
      programId: own.programId,
    }),
    "referrers.createRefCode participant",
  ),
  entry(
    "referrers.createRefCode",
    (o, own) => ({
      participantId: own.referrerParticipantId,
      programId: o.programId,
    }),
    "referrers.createRefCode Program",
  ),
  entry("referrers.createLink", (o) => ({
    refCodeId: o.refCodeId,
    slug: "taken",
  })),
  entry("links.update", (o) => ({ linkId: o.reflinkId, slug: "stolen" })),
  entry("benefitRules.create", (o) => ({
    programId: o.programId,
    eventType: "signup",
    beneficiaryRole: "referrer",
    purpose: "bonus",
    name: "Taken bonus",
    terms,
  })),
  entry("benefitRules.publishTerms", (o) => ({
    ruleId: o.signupRuleId,
    terms,
  })),
  entry("benefitRules.rename", (o) => ({
    ruleId: o.signupRuleId,
    name: "Taken",
  })),
  entry("rewards.void", (o) => ({
    rewardId: o.earnedRewardId,
    operationKey: "isolation-void",
    reasonCode: "fraud",
    reason: "Taken",
  })),
  entry("rewards.fulfill", (o) => ({ rewardId: o.earnedRewardId })),
  entry("rewards.revoke", (o) => ({ rewardId: o.earnedRewardId })),
  entry("referrals.void", (o) => ({
    referralId: o.referralId,
    operationKey: "isolation-referral-void",
    reasonCode: "fraud",
    reason: "Taken",
  })),
  entry("webhooks.update", (o) => ({
    endpointId: o.webhookEndpointId,
    enabled: false,
  })),
  entry("webhooks.remove", (o) => ({ endpointId: o.webhookEndpointId })),
  entry("webhooks.rotateSecret", (o) => ({ endpointId: o.webhookEndpointId })),
  entry("webhooks.sendTest", (o) => ({
    endpointId: o.webhookEndpointId,
    eventType: "reward.earned",
  })),
  entry("webhooks.resend", (o) => ({ deliveryId: o.webhookDeliveryId })),
  entry("deliverySettings.update", (o) => ({
    programId: o.programId,
    cashMethod: "manual",
  })),
  entry("program.duplicate", (o) => ({ id: o.programId })),
  // The referee is the route Project's own, and the refusal rolls back its
  // creation.
  entry("referrals.record", (o) => ({
    programId: o.programId,
    referee: { kind: "individual", externalId: "recorded-elsewhere" },
    refCode: o.refCode,
  })),
];
// Routes that return only the records of the route's Project for another ID.
const lists: Entry[] = [
  entry("events.getAll", o => ({ participantId: o.refereeParticipantId })),
  entry("referrals.getAll", o => ({ referrerParticipantId: o.referrerParticipantId })),
  entry("partner.payouts", o => ({ participantId: o.payeeId })),
  entry("rewards.directory", o => ({ ...directoryPage, programId: o.programId })),
  entry("partner.activity", o => ({ ...directoryPage, programId: o.draftProgramId }), "partner.activity program"),
  entry("partner.activity", o => ({ ...directoryPage, referralId: o.referralId }), "partner.activity referral"),
  entry("partner.rewards", o => ({ ...directoryPage, eventId: o.signupEventId }), "partner.rewards event"),
  entry("partner.rewards", o => ({ ...directoryPage, participantId: o.partnerParticipantId }), "partner.rewards owner"),
  entry("partner.rewards", o => ({ ...directoryPage, programId: o.draftProgramId }), "partner.rewards program"),
  entry("benefitRules.getByProgram", (o) => ({ programId: o.programId })),
  entry("benefitRules.terms", (o) => ({ ruleId: o.signupRuleId })),
  entry("webhooks.deliveries", (o) => ({ endpointId: o.webhookEndpointId })),
  entry("webhooks.attempts", (o) => ({ deliveryId: o.webhookDeliveryId })),
  // Totals name only participants of the route's Project.
  // A query string sends the IDs as one comma-separated list.
  entry("events.purchaseTotals", (o) => ({
    participantIds: `${o.referrerParticipantId},${o.refereeParticipantId}`,
  })),
  // World IDs and names contain the Project key, for example "p2-referrer".
  entry("search.global", (o) => ({ query: o.key })),
  entry("partner.search", (o) => ({ query: o.key })),
];
// A cursor is validated inside its parent scope; an out-of-scope cursor
// must not disclose whether the other project's record exists.
const cursors = [
  entry("events.getAll", (o, own) => ({ participantId: own.refereeParticipantId, beforeId: o.signupEventId })),
  entry("events.diagnosis", (o, own) => ({ eventId: own.signupEventId, beforeId: o.evaluationId })),
  entry("events.purchases", (o, own) => ({ referralId: own.referralId, beforeId: o.purchaseId })),
  entry("referrals.getAll", (o, own) => ({ referrerParticipantId: own.referrerParticipantId, beforeId: o.referralId })),
  entry("rewards.getAll", (o, own) => ({ referralId: own.referralId, beforeId: o.earnedRewardId })),
  entry("webhooks.attempts", (o, own) => ({ deliveryId: own.webhookDeliveryId, beforeId: o.attemptId })),
];

/** The records of a list response; search has two lists. */
const records = (value: unknown): unknown[] =>
  Array.isArray(value)
    ? value
    : value && typeof value === "object" && "items" in value && Array.isArray(value.items) ? value.items
    : value && typeof value === "object" && "rows" in value && Array.isArray(value.rows) ? value.rows : [
        ...(value as { participants: unknown[] }).participants,
        ...(value as { programs: unknown[] }).programs,
      ];

// Workspace B's owner in Project P3 with P1 IDs, and Workspace A's admin
// in Project P1 with sibling P2 IDs. Both roles pass every role check. A
// tenant-world Project's slug is its key ("p1"); its `slug` is a vanity link.
const variants = [
  {
    variant: "another Workspace's ID",
    user: "ownerB" as const,
    own: "p3" as const,
    other: "p1" as const,
  },
  {
    variant: "a sibling Project's ID",
    user: "adminA" as const,
    own: "p1" as const,
    other: "p2" as const,
  },
];
const cases = (entries: Entry[]) =>
  entries.flatMap((entry) =>
    variants.map((variant) => ({
      ...variant,
      entry,
      label: `${entry.name} with ${variant.variant}`,
    })),
  );
// The owner of each ID can use it, so the refusals come from Project scoping.
const owners = (entries: Entry[]) =>
  entries.flatMap((entry) =>
    (["p1", "p2"] as const).map((key) => ({ entry, key })),
  );

// A record ID field is `id`, `ids`, or a name that ends in `Id` or `Ids`. An
// external ID, for example `externalId`, is the Project's own value, not a
// record, and so is the App Store ID of the Project's app.
const recordId = (key: string) =>
  /(^ids?|Ids?)$/.test(key) && !/external|^appStoreId$/i.test(key);

/**
 * The record ID field, as "<operation> <field>", that `entry` gives an ID of
 * the `other` Project. An entry covers a field only when no other field gets
 * an ID of the `other` Project, so the refusal comes from that field.
 */
function otherIdFields({ operation, request }: Entry) {
  const facts = (owner: string) =>
    new Proxy({}, { get: (_, field) => `${owner}:${String(field)}` }) as Ids;
  const fields = Object.entries(request(facts("other"), facts("own")))
    .filter(
      ([key, value]) =>
        recordId(key) &&
        [value]
          .flat()
          .some((id) => typeof id === "string" && id.startsWith("other:")),
    )
    .map(([key]) => `${operation} ${key}`);
  return fields.length === 1 ? fields : [];
}

/**
 * The "METHOD /path" of each route that core registers under `prefix`, from
 * the printed route tree. A path parameter becomes `:`, because the tree
 * shows all parameter names of one path segment together.
 */
function registeredRoutes(prefix: string) {
  const routes: string[] = [];
  const path: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
    const node = /^((?:│ {3}| {4})*)[├└]── (\S+)(?: \((.+)\))?$/.exec(line);
    if (!node) continue;
    const [, indent = "", label = "", methods] = node;
    path.length = indent.length / 4;
    path.push(label);
    const url = path.join("");
    if (!url.startsWith(prefix)) continue;
    for (const method of methods?.split(", ") ?? [])
      if (method !== "HEAD") routes.push(`${method} ${url}`);
  }
  return routes.map((route) => route.replace(/:[^/]+/g, ":")).sort();
}

describe("Console route table", () => {
  it("names every route that core registers under /apps/v1", () => {
    expect(Object.keys(consoleRouteTable).sort()).toEqual(
      Object.keys(consoleContracts).sort(),
    );
    expect(registeredRoutes(`${appsV1Prefix}/`)).toEqual(
      [...Object.values(consoleRouteTable), ...Object.values(portalRoutes).map(({ method, path }) =>
        ({ method, url: `${appsV1Prefix}${path}` }))]
        .map(({ method, url }) => `${method} ${url.replace(/:[^/]+/g, ":")}`)
        .sort(),
    );
  });

  // Each record ID field of the Console contracts has an entry above that
  // gives it an ID of another Project.
  it("lists every record ID field in the isolation table", () => {
    const fields = Object.entries(consoleContracts).flatMap(
      ([operation, { request }]) => {
        // Another request kind needs a change here, so that no ID is missed.
        if (!(request instanceof z.ZodObject))
          throw new Error(`${operation} has a request that is not an object`);
        return Object.keys(request.shape)
          .filter(recordId)
          .map((key) => `${operation} ${key}`);
      },
    );
    const covered = [
      ...[...reads, ...writes, ...lists, ...cursors].flatMap(otherIdFields),
      // These identify global accounts or workspace membership, not a
      // project record. Each has a separate cross-scope case below.
      "workspace.team userId", "workspace.updateRole memberId", "workspace.removeMember memberId",
      "partner.verifyOwnership ownerUserId", "partner.enrollReferrer ownerUserId",
      // Fixed enum, not a row ID. partner-programs.db.test rejects other templates.
      "partner.create templateId",
      // Globally shared definitions are tested against the scoped result below.
      "partner.activity definitionId",
    ];
    expect([...new Set(covered)].sort()).toEqual(fields.sort());
  });
});

describe("Console isolation on PostgreSQL", () => {
  it("a shared signup definition never makes another project's activity visible", async () => {
    const page = await ok(users.adminA, "partner.activity", ids.p1.sandboxProjectId,
      { ...directoryPage, definitionId: "known-signup" });
    expect(page.rows.map(row => row.id)).toEqual([ids.p1.signupEventId]);
  });
  it("keeps workspace member IDs and independent ownership proofs scoped", async () => {
    const [foreign] = await sql`SELECT id FROM workspace_member WHERE workspace_id=${world.workspaceB}`;
    const before = await tableChecksums(sql);
    const memberId = foreign!.id as string;
    expect(refusal(await call(users.adminA, "workspace.removeMember", undefined, { memberId }))).toEqual(notFound);
    expect(refusal(await call(users.adminA, "workspace.updateRole", undefined, { memberId, role: "member" }))).toEqual(notFound);
    const project = ids.p2.sandboxProjectId;
    const self = { ...proof(), ownerUserId: users.adminA.userId };
    expect((await call(users.adminA, "partner.verifyOwnership", project, {
      ...self, participantId: ids.p2.partnerParticipantId,
    })).statusCode).toBe(403);
    expect((await call(users.adminA, "partner.enrollReferrer", project, {
      ...self, programId: ids.p2.programId,
    })).statusCode).toBe(403);
    expect(await tableChecksums(sql)).toEqual(before);
  });
  it.each(cases([...reads, ...writes]))(
    "[%#] answers NOT_FOUND for $label and writes nothing",
    async ({ entry, user, own, other }) => {
      const before = await tableChecksums(sql);
      const response = await call(
        users[user],
        entry.operation,
        targetProject(entry.operation, ids[own]),
        entry.request(ids[other], ids[own]),
      );
      expect(refusal(response)).toEqual(notFound);
      expect(isolatedTransport.resolve).not.toHaveBeenCalled();
      expect(isolatedTransport.send).not.toHaveBeenCalled();
      expect(await tableChecksums(sql)).toEqual(before);
    },
  );

  it("only sends the owner's signed sample to its own endpoint", async () => {
    const response = await call(users.ownerA, "webhooks.sendTest", ids.p1.projectId, {
      endpointId: ids.p1.webhookEndpointId,
      eventType: "reward.earned",
    });
    expect(response.statusCode).toBe(200);
    expect(isolatedTransport.resolve).toHaveBeenCalledExactlyOnceWith("p1.example.com");
    expect(isolatedTransport.send).toHaveBeenCalledTimes(1);
  });

  it.each(cases(cursors))("rejects a foreign cursor for $label", async ({ entry, user, own, other }) => {
    const read = (scope: Ids) => call(users[user], entry.operation, ids[own].projectId, entry.request(scope, ids[own]));
    expect((await read(ids[own])).statusCode).toBe(200);
    expect(refusal(await read(ids[other]))).toEqual({ status: 400, code: "INVALID_REQUEST" });
  });

  it.each(cases(lists))(
    "returns no records for $label",
    async ({ entry, user, own, other }) => {
      const value = await ok(
        users[user],
        entry.operation,
        targetProject(entry.operation, ids[own]),
        entry.request(ids[other], ids[own]),
      );
      expect(records(value)).toEqual([]);
    },
  );

  it.each(owners(reads))(
    "lets the owning Project read $entry.name for $key",
    async ({ entry, key }) => {
      await ok(
        users.adminA,
        entry.operation,
        targetProject(entry.operation, ids[key]),
        entry.request(ids[key], ids[key]),
      );
    },
  );

  it.each(owners(lists))(
    "lets the owning Project list $entry.name for $key",
    async ({ entry, key }) => {
      const value = await ok(
        users.adminA,
        entry.operation,
        targetProject(entry.operation, ids[key]),
        entry.request(ids[key], ids[key]),
      );
      expect(records(value)).not.toHaveLength(0);
    },
  );

  // Both Projects of Workspace A are reachable, each by its own ID.
  it.each(["p1", "p2"] as const)(
    "lists only the records of Project %s while sibling records exist",
    async (key) => {
      const projectId = ids[key].projectId;
      for (const operation of [
        "program.getAll",
        "participants.getAll",
        "referrers.getAll",
        "referrals.getAll",
        "events.getAll",
        "rewards.getAll",
        "rewards.evaluations",
      ] as const) {
        const rows = await ok(users.adminA, operation, projectId);
        expect(rows, operation).not.toHaveLength(0);
        for (const row of rows) expect(row.projectId).toBe(ids[key].projectId);
      }
    },
  );

  it("reaches both Projects of a pair by ID, each with its counterpart", async () => {
    for (const key of ["p1", "p2"] as const) {
      const { projectId, sandboxProjectId } = ids[key];
      expect(await ok(users.memberA, "project.get", projectId)).toMatchObject({
        id: projectId,
        environment: "live",
        liveProjectId: null,
        counterpartId: sandboxProjectId,
      });
      expect(
        await ok(users.memberA, "project.get", sandboxProjectId),
      ).toMatchObject({
        id: sandboxProjectId,
        environment: "sandbox",
        liveProjectId: projectId,
        counterpartId: projectId,
      });
    }
  });

  it("lets a Workspace read and update each of its Projects by ID", async () => {
    for (const key of ["p1", "p2"] as const) {
      const { projectId } = ids[key];
      expect(await ok(users.adminA, "project.get", projectId)).toMatchObject({
        id: projectId,
        slug: ids[key].key,
      });
      expect(
        await ok(users.adminA, "project.update", projectId, {
          name: `Renamed ${key}`,
        }),
      ).toMatchObject({ id: projectId, name: `Renamed ${key}` });
      expect(
        await ok(users.adminA, "projectSecrets.get", projectId),
      ).toMatchObject({ clientId: ids[key].clientId });
    }
  });

  it("rotates the client secret of the named Project only", async () => {
    const before = await ok(
      users.adminA,
      "projectSecrets.get",
      ids.p2.projectId,
    );
    const rotated = await ok(
      users.adminA,
      "projectSecrets.rotate",
      ids.p1.projectId,
    );
    expect(rotated.clientId).toBe(ids.p1.clientId);
    expect(rotated.clientSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(rotated.clientSecret).not.toBe(ids.p1.clientSecret);
    expect(
      await ok(users.adminA, "projectSecrets.get", ids.p1.projectId),
    ).toEqual(rotated);
    expect(
      await ok(users.adminA, "projectSecrets.get", ids.p2.projectId),
    ).toEqual(before);
  });

  it("finds no Project by its slug", async () => {
    for (const segment of [ids.p1.key, ids.p2.key])
      expect(refusal(await call(users.adminA, "project.get", segment))).toEqual(
        notFound,
      );
  });
});

// Every Project route, with valid IDs of the Project that the route names. A
// guard test keeps this table complete.
const partnerRequests = {
  "partner.payouts": () => ({}),
  ...settlementRequests,
  "partner.list": () => ({}),
  "partner.settings": (own: Ids) => ({ programId: own.programId }),
  "partner.publish": review,
  "partner.selfService": (own: Ids) => ({ programId: own.programId, enabled: false }),
  "partner.verifyOwnership": (own: Ids) => ({ ...proof(), participantId: own.partnerParticipantId }),
  "partner.enrollReferrer": (own: Ids) => ({ ...proof(), programId: own.programId }),
  "partner.setCodeActive": (own: Ids) => ({ codeId: own.partnerCodeId, isActive: false }),
  "partner.eventCreate": (o: Ids) => ({ eventType: "signup", programId: o.draftProgramId, participantId: o.partnerParticipantId }),
  "partner.eventStatus": (o: Ids) => ({ id: o.signupEventId, status: "failed", reason: "Manual review" }),
  "partner.ruleReorder": (o: Ids) => ruleOrder(o, o),
  "partner.ruleUpdate": (o: Ids) => ({ ...editPartner(o), id: o.signupRuleId, name: "Updated" }),
  "partner.ruleToggle": (o: Ids) => ({ ...editPartner(o), id: o.signupRuleId }),
  "partner.ruleRemove": (o: Ids) => ({ ...editPartner(o), id: o.signupRuleId }),
  "partner.ruleCreate": (o: Ids) => ({ ...editPartner(o), ...welcome, isActive: false }),
  "partner.configure": setup,
  "partner.approve": approval,
  "partner.archive": editPartner,
};
const projectRequests: Partial<
  Record<ConsoleOperation, (own: Ids) => Request>
> = {
  "partner.catalog": () => ({}),
  "partner.search": (own) => ({ query: own.key }),
  "partner.get": o => ({ programId: o.programId }),
  "partner.create": () => ({ templateId: "double-sided", name: "New" }),
  "partner.update": o => ({ ...editPartner(o), name: "Local" }),
  ...partnerRequests,
  ...partnerDetails,
  "partner.activity": () => directoryPage,
  "partner.rewards": () => directoryPage,
  "events.directory": () => directoryPage,
  "customers.directory": () => directoryPage,
  "rewards.directory": () => directoryPage,
  "analytics.summary": (own) => ({ programId: own.programId }),
  "analytics.period": (own) => ({ ...period, programId: own.programId }),
  "benefitRules.create": (own) => ({
    programId: own.programId,
    eventType: "signup",
    beneficiaryRole: "referrer",
    purpose: "bonus",
    name: "Scoped bonus",
    terms,
  }),
  "benefitRules.getByProgram": (own) => ({ programId: own.programId }),
  "benefitRules.publishTerms": (own) => ({ ruleId: own.signupRuleId, terms }),
  "benefitRules.rename": (own) => ({
    ruleId: own.signupRuleId,
    name: "Scoped",
  }),
  "benefitRules.terms": (own) => ({ ruleId: own.signupRuleId }),
  "events.getAll": () => ({}),
  "events.getById": (own) => ({ id: own.signupEventId }),
  "events.purchases": () => ({}),
  "events.diagnosis": (own) => ({ eventId: own.signupEventId }),
  "events.purchaseTotals": (own) => ({
    participantIds: own.referrerParticipantId,
  }),
  "project.get": () => ({}),
  // A URL changes only its Project; a new name also renames the Sandbox of
  // the pair, which the referral service tests cover.
  "project.update": () => ({ url: "https://scoped.example.test" }),
  "project.updateMobileApp": () => ({
    playPackageName: "com.example.app",
    appStoreId: null,
    androidRedirect: true,
    iosInterstitial: false,
  }),
  "project.updateQualifyingEventTypes": () => ({
    qualifyingEventTypes: ["signup", "purchase"],
  }),
  "projectSecrets.get": () => ({}),
  "projectSecrets.rotate": () => ({}),
  "participants.getAll": () => ({}),
  "participants.getById": (own) => ({ id: own.refereeParticipantId }),
  "program.create": () => ({
    name: "Scoped Program",
    landingPageUrl: "https://example.test/signup",
  }),
  "program.getAll": () => ({}),
  "program.getById": (own) => ({ id: own.programId }),
  "program.readiness": (own) => ({ id: own.programId }),
  "program.publish": (own) => ({ id: own.draftProgramId }),
  "program.pause": (own) => ({ id: own.draftProgramId }),
  "program.resume": (own) => ({ id: own.draftProgramId }),
  "program.end": (own) => ({ id: own.draftProgramId }),
  "program.updateConfig": (own) => ({
    id: own.programId,
    config: programConfig,
  }),
  "program.updateName": (own) => ({ id: own.programId, name: "Scoped" }),
  "referrals.getAll": () => ({}),
  "referrals.getById": (own) => ({ id: own.referralId }),
  // Before referrers.endEnrollment: the referrer is enrolled now.
  "referrals.record": (own) => ({
    programId: own.programId,
    referee: { kind: "individual", externalId: `${own.key}-scoped-recorded` },
    refCode: own.refCode,
  }),
  "referrers.createRefCode": (own) => ({
    participantId: own.referrerParticipantId,
    programId: own.programId,
  }),
  "referrers.createLink": (own) => ({
    refCodeId: own.refCodeId,
    slug: "scoped-link",
  }),
  "links.getAll": () => ({}),
  "links.update": (own) => ({ linkId: own.reflinkId, destinationUrl: null }),
  "referrers.endEnrollment": (own) => ({ enrollmentId: own.enrollmentId }),
  // The route's Project gets a new participant with this reference.
  "referrers.enroll": (own) => ({
    participant: { kind: "group", externalId: "scoped-referrer" },
    programId: own.programId,
  }),
  "referrers.enrollById": (own) => ({
    participantId: own.refereeParticipantId,
    programId: own.programId,
  }),
  "referrers.getAll": () => ({}),
  "rewards.adjustments": () => ({}),
  "rewards.evaluations": () => ({}),
  "rewards.getAll": () => ({}),
  "rewards.getById": (own) => ({ id: own.earnedRewardId }),
  // Before rewards.void: a void before the grant cancels the delivery.
  "rewards.fulfill": (own) => ({ rewardId: own.earnedRewardId }),
  "rewards.void": (own) => ({
    rewardId: own.earnedRewardId,
    operationKey: "scoped-void",
    reasonCode: "fraud",
    reason: "Scoped",
  }),
  "customUnits.getAll": () => ({}),
  "customUnits.create": () => ({ key: "scoped_unit", name: "Scoped unit" }),
  "customUnits.update": (own) => ({ key: own.customUnitKey, name: "Scoped" }),
  "customUnits.remove": () => ({ key: "scoped_unit" }),
  // After rewards.void: a voided Reward that was granted takes a revocation.
  "rewards.revoke": (own) => ({ rewardId: own.earnedRewardId }),
  "deliverySettings.get": (own) => ({ programId: own.programId }),
  "deliverySettings.update": (own) => ({
    programId: own.programId,
    creditMethod: "manual",
  }),
  "webhooks.getAll": () => ({}),
  "webhooks.create": () => ({ url: "https://scoped.example.test/hook" }),
  "webhooks.update": (own) => ({
    endpointId: own.webhookEndpointId,
    description: "Scoped",
  }),
  "webhooks.rotateSecret": (own) => ({ endpointId: own.webhookEndpointId }),
  // The transport refuses the example host, so nothing leaves the test.
  "webhooks.sendTest": (own) => ({
    endpointId: own.webhookEndpointId,
    eventType: "reward.earned",
  }),
  "webhooks.deliveries": () => ({}),
  "webhooks.attempts": (own) => ({ deliveryId: own.webhookDeliveryId }),
  "webhooks.resend": (own) => ({ deliveryId: own.webhookDeliveryId }),
  // Last: it removes the endpoint and its deliveries.
  "webhooks.remove": (own) => ({ endpointId: own.webhookEndpointId }),
  "search.global": (own) => ({ query: own.key }),
  "program.duplicate": (own) => ({ id: own.programId }),
  // Last: it voids the Rewards of the world's referral.
  "referrals.void": (own) => ({
    referralId: own.referralId,
    operationKey: "scoped-referral-void",
    reasonCode: "fraud",
    reason: "Scoped",
  }),
};
// Do not fabricate positive revisions and approval hashes. These are consecutive
// operations on one editable program, including a real last read before approval.
async function currentRequest(operation: ConsoleOperation, request: (own: Ids) => Request, own: Ids): Promise<Request> {
  const body = request(own);
  if (!operation.startsWith("partner.") || !("revision" in body)) return body;
  const draft = await ok(users.adminA, "partner.get", own.sandboxProjectId, { programId: own.draftProgramId });
  if (operation === "partner.approve") return { ...body, revision: draft.revision, version: draft.version,
    termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint, reviewedPeriod: draft.period };
  return { ...body, revision: draft.revision };
}
const projectRoutes = Object.entries(projectRequests) as [
  ConsoleOperation,
  (own: Ids) => Request,
][];

describe("Console Project routes on PostgreSQL", () => {
  it("lists every Project route in the Project table", () => {
    expect(Object.keys(projectRequests).sort()).toEqual(
      Object.entries(consoleRouteTable)
        .filter(([, { project }]) => project)
        .map(([operation]) => operation)
        .sort(),
    );
  });

  // A stale tab or a shared link can name another Workspace's Project:
  // Workspace B's owner names P1 of Workspace A, with P1's own IDs.
  it.each(projectRoutes)(
    "answers NOT_FOUND for %s with another Workspace's Project and writes nothing",
    async (operation, request) => {
      const before = await tableChecksums(sql);
      const response = await call(
        users.ownerB,
        operation,
        ids.p1.projectId,
        request(ids.p1),
      );
      expect(refusal(response)).toEqual(notFound);
      expect(await tableChecksums(sql)).toEqual(before);
    },
  );

  it.each(projectRoutes)(
    "answers NOT_FOUND for %s with another Workspace's Sandbox and writes nothing",
    async (operation, request) => {
      const before = await tableChecksums(sql);
      const response = await call(
        users.ownerB,
        operation,
        ids.p1.sandboxProjectId,
        request(ids.p1),
      );
      expect(refusal(response)).toEqual(notFound);
      expect(await tableChecksums(sql)).toEqual(before);
    },
  );

  it.each(projectRoutes)(
    "answers NOT_FOUND for %s with an unknown Project and writes nothing",
    async (operation, request) => {
      const before = await tableChecksums(sql);
      const response = await call(
        users.adminA,
        operation,
        "unknown-project",
        request(ids.p1),
      );
      expect(refusal(response)).toEqual(notFound);
      expect(await tableChecksums(sql)).toEqual(before);
    },
  );

  // Every route reaches sibling Project P2 by its ID, so the refusals above
  // come from the route's Project. P2 is not the default Project, and each
  // call changes no row outside P2. In table order, each write is valid after
  // the ones before it.
  it("uses a sibling Project P2 that is not the default Project", async () => {
    expect((await defaultProject(db, world.workspaceA))?.id).toBe(
      ids.p1.projectId,
    );
  });
  it.each(projectRoutes)(
    "reaches Project P2 through %s and changes only P2",
    async (operation, request) => {
      const projectId = targetProject(operation, ids.p2);
      const before = await checksumsOutside(projectId);
      await ok(users.adminA, operation, projectId, await currentRequest(operation, request, ids.p2));
      expect(await checksumsOutside(projectId)).toEqual(before);
    },
  );
});

// The Workspace routes, with valid requests. With the Project table above,
// this covers every Console route; a guard test keeps it complete.
const workspaceRequests: Partial<Record<ConsoleOperation, () => Request>> = {
  "console.invite": () => ({}),
  "project.getAll": () => ({}),
  "programTemplates.getAll": () => ({}),
  "project.create": () => ({
    name: "Scoped Project",
    url: "https://example.test",
  }),
  "workspace.leave": () => ({}),
  "workspace.team": () => ({}),
  "workspace.updateRole": () => ({ memberId: "member-a", role: "admin" }),
  "workspace.removeMember": () => ({ memberId: "member-a" }),
};

// The path names the Workspace, the guard checks the user's membership in it, and the session's active Workspace plays no part.
describe("Console Workspace scope on PostgreSQL", () => {
  it("resolves every membership and invitation after an expiry-heavy first page", async () => {
    const user = await consoleSession("directory", world.workspaceA, "admin");
    const created = await db.insert(schema.workspace).values(
      Array.from({ length: 201 }, (_, n) => ({ name: `Directory ${n}`, slug: `directory-${n}` })),
    ).returning({ id: schema.workspace.id });
    await db.insert(schema.workspaceMember).values(created.map(({ id }) => ({
      workspaceId: id, userId: user.userId, role: "member",
    })));
    const read = (suffix: string, who = user) => app.inject({
      method: "GET", url: `/api/auth/refref/${suffix}`,
      headers: { origin: appOrigin, cookie: who.cookie },
    });
    const page = async (after?: string) => {
      const response = await read("workspaces?limit=100" + (after ? `&after=${encodeURIComponent(after)}` : ""));
      expect(response.statusCode).toBe(200);
      return response.json<{ items: { id: string }[]; nextCursor?: string }>();
    };
    const first = await page();
    const seen = first.items.map(item => item.id);
    const reference = await sql`SELECT workspace_id FROM workspace_member WHERE user_id = ${user.userId} ORDER BY workspace_id`;
    const omitted = reference.find(row => !seen.includes(row.workspace_id))!.workspace_id as string;
    expect(first.nextCursor).toBeDefined();
    let cursor = first.nextCursor;
    while (cursor) {
      const response = await page(cursor);
      seen.push(...response.items.map(item => item.id));
      cursor = response.nextCursor;
    }
    expect(seen).toEqual(reference.map(row => row.workspace_id));
    expect(seen).not.toContain(world.workspaceB);
    await setActive(user, omitted);
    const organizationId = created[0]!.id;
    await db.insert(schema.invitation).values(Array.from({ length: 205 }, (_, i) => ({
      organizationId, inviterId: user.userId, email: `invite${i}@directory.test`, role: "member",
      status: i < 203 ? ["pending", "canceled", "accepted"][i % 3]! : "pending",
      expiresAt: new Date(Date.now() + (i < 203 && i % 3 === 0 ? -86_400_000 : 86_400_000)),
    })));
    const pending = `invitations?organizationId=${organizationId}&status=pending&limit=1`;
    expect((await read(pending)).statusCode).toBe(403);
    await sql`UPDATE workspace_member SET role = 'admin' WHERE workspace_id = ${organizationId} AND user_id = ${user.userId}`;
    const one = (await read(pending)).json();
    expect(one.items).toHaveLength(1);
    expect(one.nextCursor).toBeDefined();
    const last = (await read(`${pending}&after=${encodeURIComponent(one.nextCursor)}`)).json();
    expect([...one.items, ...last.items].map(({ email }) => email).sort()).toEqual([
      "invite203@directory.test", "invite204@directory.test",
    ]);
    expect(last.nextCursor).toBeUndefined();
    expect((await read(pending, users.ownerB)).statusCode).toBe(403);
    await sql`DELETE FROM workspace_member WHERE workspace_id = ${organizationId} AND user_id = ${user.userId}`;
    expect((await read(`${pending}&after=${encodeURIComponent(one.nextCursor)}`)).statusCode).toBe(403);
  });
  it("lists every Console route in the Project or Workspace table", () => {
    expect(
      [
        ...Object.keys(projectRequests),
        ...Object.keys(workspaceRequests),
      ].sort(),
    ).toEqual(Object.keys(consoleRouteTable).sort());
    expect(
      Object.keys(workspaceRequests).filter(
        (operation) => consoleRouteTable[operation as ConsoleOperation].project,
      ),
    ).toEqual([]);
  });

  // A shared link or a guessed ID can name a Workspace the user is not in:
  // Workspace B's owner names Workspace A, with P1's own slug and IDs. The
  // owner role passes every role check, so the refusal is the membership's.
  it.each([
    ...projectRoutes,
    ...(Object.entries(workspaceRequests) as [
      ConsoleOperation,
      () => Request,
    ][]),
  ] as [ConsoleOperation, (own: Ids) => Request][])(
    "answers NOT_FOUND for %s under a Workspace the user is not a member of and writes nothing",
    async (operation, request) => {
      const before = await tableChecksums(sql);
      const response = await call(
        inWorkspace(users.ownerB, world.workspaceA),
        operation,
        consoleRouteTable[operation].project ? ids.p1.projectId : undefined,
        request(ids.p1),
      );
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        error: { code: "NOT_FOUND", message: "Workspace not found." },
      });
      expect(await tableChecksums(sql)).toEqual(before);
    },
  );

  // An admin of both Workspaces passes the Workspace check for A, so only the
  // Project check refuses P3 of Workspace B under Workspace A.
  it.each(projectRoutes)(
    "answers NOT_FOUND for %s with a Project of Workspace B under Workspace A, for a member of both, and writes nothing",
    async (operation, request) => {
      const before = await tableChecksums(sql);
      const response = await call(
        inWorkspace(users.adminAB, world.workspaceA),
        operation,
        ids.p3.projectId,
        request(ids.p3),
      );
      expect(response.json()).toMatchObject({
        error: { code: "NOT_FOUND", message: "Project not found." },
      });
      expect(response.statusCode).toBe(404);
      expect(await tableChecksums(sql)).toEqual(before);
    },
  );

  // The session of `adminAB` has Workspace B active. Each request still reads
  // and writes the Workspace of its path, as two tabs of one session would.
  it("reads and writes the path Workspace while another Workspace is active", async () => {
    const inA = inWorkspace(users.adminAB, world.workspaceA);
    const inB = inWorkspace(users.adminAB, world.workspaceB);
    const listed = async (session: Session) =>
      (await ok(session, "project.getAll", undefined)).map(
        ({ id, workspaceId }) => ({ id, workspaceId }),
      );
    const listedInA = await listed(inA);
    expect(listedInA).toEqual(
      expect.arrayContaining(
        [ids.p1, ids.p2].map((p) => ({
          id: p.projectId,
          workspaceId: world.workspaceA,
        })),
      ),
    );
    expect(listedInA.map(({ workspaceId }) => workspaceId)).toEqual(
      listedInA.map(() => world.workspaceA),
    );
    expect(await listed(inB)).toEqual([
      { id: ids.p3.projectId, workspaceId: world.workspaceB },
    ]);

    const created = await ok(inA, "project.create", undefined, {
      name: "Created in A",
      url: "https://example.test",
    });
    expect(
      await sql`SELECT workspace_id FROM project WHERE id IN ${sql([created.id, created.sandbox.id])}`,
    ).toEqual([
      { workspace_id: world.workspaceA },
      { workspace_id: world.workspaceA },
    ]);
    expect((await listed(inB)).map(({ id }) => id)).toEqual([ids.p3.projectId]);
    expect(await ok(inB, "project.get", ids.p3.projectId)).toMatchObject({
      id: ids.p3.projectId,
    });
    expect(await ok(inA, "project.get", ids.p1.projectId)).toMatchObject({
      id: ids.p1.projectId,
    });
  });
});

// A member leaves the Workspace of the path with the cleanup of a removal.
describe("Leaving a Workspace on PostgreSQL", () => {
  /** The user's memberships, by Workspace. */
  const memberships = (userId: string) =>
    sql<{ workspace_id: string; role: string }[]>`
      SELECT workspace_id, role FROM workspace_member WHERE user_id = ${userId}
      ORDER BY created_at, id`;
  const sessionState = async (session: Session) => {
    const [state] = await sql<
      { active: string | null; last_active: string | null }[]
    >`SELECT s.active_organization_id AS active,
        u.last_active_organization_id AS last_active
      FROM session s JOIN "user" u ON u.id = s.user_id
      WHERE s.user_id = ${session.userId}`;
    return state;
  };

  /** The Workspace that the user owns: the personal one of sign-up. */
  const ownedWorkspace = async (userId: string) => {
    const [own] = await sql<{ workspace_id: string }[]>`
      SELECT workspace_id FROM workspace_member
      WHERE user_id = ${userId} AND role = 'owner'`;
    if (!own) throw new Error(`No owned Workspace for ${userId}`);
    return own.workspace_id;
  };

  it("teamScope: returns colleagues only in the URL workspace, with counts before filtering", async () => {
    const user = inWorkspace(users.adminAB, world.workspaceA);
    const base = await ok(user, "workspace.team", undefined, { limit: 1 });
    const filtered = await ok(user, "workspace.team", undefined, { userId: users.memberA.userId });
    expect(filtered.currentUserId).toBe(user.userId);
    expect(filtered.currentUserRole).toBe("admin");
    expect(filtered.counts).toEqual(base.counts);
    const [counts] = await sql`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE role = 'owner')::int AS owners,
      count(*) FILTER (WHERE role = 'admin')::int AS admins
      FROM workspace_member WHERE workspace_id = ${world.workspaceA}`;
    expect(filtered.counts).toEqual(counts);
    expect(filtered.members).toHaveLength(1);
    expect(filtered.members[0]).toMatchObject({ userId: users.memberA.userId, role: "member", joinedAt: expect.any(Date), isCurrentUser: false });
    expect(Object.keys(filtered.members[0]!).sort()).toEqual(["avatar", "email", "isCurrentUser", "joinedAt", "memberId", "name", "role", "userId"]);
    const second = await ok(users.memberA, "workspace.team", undefined, { offset: 1, limit: 1 });
    const pair = await ok(users.memberA, "workspace.team", undefined, { limit: 2 });
    expect(pair.members.map(m => m.memberId)).toEqual([base.members[0]!.memberId, second.members[0]!.memberId]);
    for (const userId of [users.ownerB.userId, "no-such-person"]) {
      expect(refusal(await call(user, "workspace.team", undefined, { userId }))).toEqual(notFound);
    }
    for (const bad of [{ limit: 101 }, { limit: 0 }, { offset: -1 }, { accessToken: "unexpected" }])
      expect((await call(user, "workspace.team", undefined, bad)).statusCode).toBe(400);
  });

  it("guards the administrative role endpoints and refuses alternate BA writers", async () => {
    const single = await consoleSession("sole-team-admin", world.workspaceA, "member");
    const organizationId = await ownedWorkspace(single.userId);
    const owner = inWorkspace(single, organizationId);
    const [self] = await sql`SELECT id FROM workspace_member WHERE workspace_id = ${organizationId}`;
    const memberId = self!.id as string;
    expect(refusal(await call(owner, "workspace.updateRole", undefined, { memberId, role: "member" }))).toEqual({status:409,code:"CONFLICT"});
    expect((await call(owner, "workspace.updateRole", undefined, { memberId, role: "member,owner" })).statusCode).toBe(400);
    expect((await call(owner, "workspace.removeMember", undefined, { memberId })).statusCode).toBe(403);
    for (const [action, input] of [
      ["update-member-role", { organizationId, memberId, role: "owner" }],
      ["remove-member", { organizationId, memberIdOrEmail: memberId }],
      ["invite-member", { organizationId, role: ["member", "owner"], email: "blocked@example.test" }],
    ] as const) {
      const denied = await app.inject({ method: "POST", url: `/api/auth/organization/${action}`,
        headers: { origin: appOrigin, cookie: owner.cookie }, payload: input });
      expect([400, 403, 404]).toContain(denied.statusCode);
    }
    expect(await sql`SELECT id, role FROM workspace_member WHERE workspace_id = ${organizationId}`)
      .toEqual([{id: memberId, role: "owner"}]);
    expect(await sql`SELECT id FROM invitation WHERE organization_id = ${organizationId}`).toHaveLength(0);
    await ok(single, "workspace.leave", undefined);
  });
  it("refuses the last owner and writes nothing", async () => {
    const solo = await consoleSession("solo-owner", world.workspaceA, "member");
    const personal = inWorkspace(solo, await ownedWorkspace(solo.userId));
    const before = await tableChecksums(sql);
    expect(refusal(await call(personal, "workspace.leave", undefined))).toEqual(
      { status: 409, code: "CONFLICT" },
    );
    expect(await tableChecksums(sql)).toEqual(before);
    // Leave A, so the later suites see Workspace A as before.
    await ok(solo, "workspace.leave", undefined);
  });

  it("removes only the member's row of the path Workspace and moves the session to the member's own Workspace", async () => {
    const leaver = await consoleSession("leaver-a", world.workspaceA, "member");
    const personal = {
      workspace_id: await ownedWorkspace(leaver.userId),
      role: "owner",
    };
    await setActive(leaver, world.workspaceA);
    const othersBefore = await sql`
      SELECT id, user_id, role FROM workspace_member
      WHERE user_id <> ${leaver.userId} ORDER BY id`;

    const left = await ok(leaver, "workspace.leave", undefined);

    expect(left).toEqual({ workspaceId: personal.workspace_id });
    expect(await memberships(leaver.userId)).toEqual([personal]);
    expect(
      await sql`SELECT id, user_id, role FROM workspace_member
        WHERE user_id <> ${leaver.userId} ORDER BY id`,
    ).toEqual(othersBefore);
    expect(await sessionState(leaver)).toEqual({
      active: personal.workspace_id,
      last_active: personal.workspace_id,
    });
    // Access ends at once.
    expect(refusal(await call(leaver, "project.getAll", undefined))).toEqual(
      notFound,
    );
    expect(refusal(await call(leaver, "workspace.leave", undefined))).toEqual(
      notFound,
    );
  });

  it("keeps the active Workspace of a session that had another one active", async () => {
    const leaver = await consoleSession("leaver-ab", world.workspaceA, "admin");
    await db.insert(schema.workspaceMember).values({
      workspaceId: world.workspaceB,
      userId: leaver.userId,
      role: "member",
    });
    await setActive(leaver, world.workspaceB);

    await ok(leaver, "workspace.leave", undefined);

    expect(await sessionState(leaver)).toEqual({
      active: world.workspaceB,
      last_active: world.workspaceB,
    }); // Leave B too, so the later suites see Workspace B as before.
    await ok(
      inWorkspace(leaver, world.workspaceB),
      "workspace.leave",
      undefined,
    );
  });

  it("lets an owner leave when another owner stays", async () => {
    const first = await consoleSession(
      "first-owner",
      world.workspaceA,
      "member",
    );
    const workspaceId = await ownedWorkspace(first.userId);
    const second = await consoleSession("second-owner", workspaceId, "owner");

    await ok(second, "workspace.leave", undefined);

    expect(
      await sql`SELECT user_id, role FROM workspace_member
        WHERE workspace_id = ${workspaceId}`,
    ).toEqual([{ user_id: first.userId, role: "owner" }]);
    await ok(first, "workspace.leave", undefined);
  });

  it("gives a member who leaves the last membership a new personal Workspace", async () => {
    const leaver = await consoleSession(
      "leaver-only",
      world.workspaceA,
      "member",
    );
    await sql`DELETE FROM workspace_member
      WHERE user_id = ${leaver.userId} AND workspace_id <> ${world.workspaceA}`;

    const left = await ok(leaver, "workspace.leave", undefined);

    expect(await memberships(leaver.userId)).toEqual([
      { workspace_id: left.workspaceId, role: "owner" },
    ]);
    expect(left.workspaceId).not.toBe(world.workspaceA);
  });
});

// The /apps/v1 guard does not check the Origin of a GET or HEAD request, and
// a HEAD request runs the GET handler. So no GET route writes.
describe("Console GET routes on PostgreSQL", () => {
  const getRoutes = (Object.keys(consoleRouteTable) as ConsoleOperation[])
    .filter((operation) => consoleRouteTable[operation].method === "GET")
    .map((operation) => [operation] as const);

  it.each(getRoutes)("changes no row through %s", async (operation) => {
    const request = projectRequests[operation];
    const before = await tableChecksums(sql);
    await ok(
      users.adminA,
      operation,
      request ? targetProject(operation, ids.p2) : undefined,
      request?.(ids.p2),
    );
    expect(await tableChecksums(sql)).toEqual(before);
  });
});

// The @refref/referral Console suite tests the Project order.
describe("Console default Project on PostgreSQL", () => {
  it("lists the path Workspace's Live Projects, starting with the default", async () => {
    const projects = await ok(users.memberA, "project.getAll", undefined);
    expect(projects.map((project) => project.workspaceId)).toEqual(
      projects.map(() => world.workspaceA),
    );
    // Each Live Project has its Sandbox; a Sandbox is never a separate row.
    expect(projects).toEqual(
      expect.arrayContaining(
        [ids.p1, ids.p2].map(
          (p) =>
            expect.objectContaining({
              id: p.projectId,
              sandbox: { id: p.sandboxProjectId, slug: p.sandboxSlug },
            }) as unknown,
        ),
      ),
    );
    expect(projects.map((project) => project.environment)).toEqual(
      projects.map(() => "live"),
    );
    expect(projects[0]?.id).toBe(
      (await defaultProject(db, world.workspaceA))?.id,
    );
  });
});

describe("Console role checks on PostgreSQL", () => {
  // Ordered so that each route call is valid for an admin after the ones
  // before it. A guard test keeps it complete.
  const adminRoutes: {
    operation: ConsoleOperation;
    request: (own: Ids) => Request;
  }[] = [
    ...Object.entries(partnerRequests).map(([key, request]) => ({ operation: key as ConsoleOperation, request })),
    { operation: "workspace.updateRole", request: () => ({ memberId: memberForRole, role: "admin" }) },
    { operation: "workspace.removeMember", request: () => ({ memberId: memberForRole }) },
    {
      operation: "referrers.enroll",
      request: (own) => ({
        participant: { kind: "group", externalId: "role-referrer" },
        programId: own.programId,
      }),
    },
    {
      operation: "referrers.enrollById",
      request: (own) => ({
        participantId: own.refereeParticipantId,
        programId: own.programId,
      }),
    },
    {
      operation: "referrers.createRefCode",
      request: (own) => ({
        participantId: own.referrerParticipantId,
        programId: own.programId,
      }),
    },
    {
      operation: "referrers.createLink",
      request: (own) => ({ refCodeId: own.refCodeId, slug: "role-link" }),
    },
    {
      operation: "links.update",
      request: (own) => ({ linkId: own.reflinkId, destinationUrl: null }),
    },
    {
      operation: "project.updateQualifyingEventTypes",
      request: () => ({ qualifyingEventTypes: ["purchase"] }),
    },
    {
      operation: "project.updateMobileApp",
      request: () => ({
        playPackageName: null,
        appStoreId: "123456789",
        androidRedirect: false,
        iosInterstitial: true,
      }),
    },
    {
      operation: "program.create",
      request: () => ({
        name: "Role Program",
        landingPageUrl: "https://example.test/signup",
      }),
    },
    {
      operation: "program.updateName",
      request: (own) => ({ id: own.programId, name: "Renamed" }),
    },
    {
      operation: "program.updateConfig",
      request: (own) => ({ id: own.programId, config: programConfig }),
    },
    {
      operation: "benefitRules.create",
      request: (own) => ({
        programId: own.programId,
        eventType: "signup",
        beneficiaryRole: "referrer",
        purpose: "bonus",
        name: "Role bonus",
        terms,
      }),
    },
    {
      operation: "benefitRules.publishTerms",
      request: (own) => ({ ruleId: own.signupRuleId, terms }),
    },
    {
      operation: "benefitRules.rename",
      request: (own) => ({ ruleId: own.signupRuleId, name: "Renamed" }),
    },
    // Before rewards.void: a void before the grant cancels the delivery.
    {
      operation: "rewards.fulfill",
      request: (own) => ({ rewardId: own.earnedRewardId }),
    },
    {
      operation: "rewards.void",
      request: (own) => ({
        rewardId: own.earnedRewardId,
        operationKey: "role-void",
        reasonCode: "operator_error",
        reason: "Role check void",
      }),
    },
    { operation: "projectSecrets.get", request: () => ({}) },
    { operation: "projectSecrets.rotate", request: () => ({}) },
    {
      operation: "project.create",
      request: () => ({ name: "Role Project", url: "https://example.test" }),
    },
    // Before referrers.endEnrollment: the referrer is enrolled now.
    {
      operation: "referrals.record",
      request: (own) => ({
        programId: own.programId,
        referee: { kind: "individual", externalId: `${own.key}-role-recorded` },
        refCode: own.refCode,
      }),
    },
    {
      operation: "referrers.endEnrollment",
      request: (own) => ({ enrollmentId: own.enrollmentId }),
    },
    {
      operation: "customUnits.create",
      request: () => ({ key: "role_unit", name: "Role unit" }),
    },
    {
      operation: "customUnits.update",
      request: () => ({ key: "role_unit", name: "Renamed unit" }),
    },
    { operation: "customUnits.remove", request: () => ({ key: "role_unit" }) },
    // After rewards.void: a granted, voided Reward takes a revocation.
    {
      operation: "rewards.revoke",
      request: (own) => ({ rewardId: own.earnedRewardId }),
    },
    {
      operation: "webhooks.create",
      request: () => ({ url: "https://role.example.test/hook" }),
    },
    {
      operation: "webhooks.update",
      request: (own) => ({
        endpointId: own.webhookEndpointId,
        description: "Role",
      }),
    },
    {
      operation: "webhooks.rotateSecret",
      request: (own) => ({ endpointId: own.webhookEndpointId }),
    },
    {
      operation: "webhooks.sendTest",
      request: (own) => ({
        endpointId: own.webhookEndpointId,
        eventType: "reward.earned",
      }),
    },
    {
      operation: "webhooks.resend",
      request: (own) => ({ deliveryId: own.webhookDeliveryId }),
    },
    {
      operation: "webhooks.remove",
      request: (own) => ({ endpointId: own.webhookEndpointId }),
    },
    {
      operation: "deliverySettings.update",
      request: (own) => ({
        programId: own.programId,
        discountMethod: "manual",
      }),
    },
    {
      operation: "program.duplicate",
      request: (own) => ({ id: own.programId }),
    },
    // The lifecycle of the draft Program, in its order.
    ...(
      [
        "program.publish",
        "program.pause",
        "program.resume",
        "program.end",
      ] as const
    ).map((operation) => ({
      operation,
      request: (own: Ids) => ({ id: own.draftProgramId }),
    })),
    {
      operation: "referrals.void",
      request: (own) => ({
        referralId: own.referralId,
        operationKey: "role-referral-void",
        reasonCode: "fraud",
        reason: "Role",
      }),
    },
  ];
  /** The Project slug of the route: none for a Workspace route. */
  const slugOf = (operation: ConsoleOperation) =>
    consoleRouteTable[operation].project ? targetProject(operation, ids.p1) : undefined;

  it("lists every owner or admin route in the role table", () => {
    expect(adminRoutes.map(({ operation }) => operation).sort()).toEqual(
      Object.entries(consoleRouteTable)
        .filter(([, { admin }]) => admin)
        .map(([operation]) => operation)
        .sort(),
    );
  });

  it.each(adminRoutes)(
    "refuses a member $operation and writes nothing",
    async ({ operation, request }) => {
      const before = await tableChecksums(sql);
      const response = await call(
        users.memberA,
        operation,
        slugOf(operation),
        request(ids.p1),
      );
      expect(refusal(response)).toEqual({ status: 403, code: "FORBIDDEN" });
      expect(await tableChecksums(sql)).toEqual(before);
    },
  );

  it("lets a Workspace admin use the admin routes", async () => {
    for (const { operation, request } of adminRoutes)
      await ok(users.adminA, operation, slugOf(operation), await currentRequest(operation, request, ids.p1));
  });
});

describe("Console reward void on PostgreSQL", () => {
  // Project P3: the tests above void the Rewards of P1 and P2.
  it("shows the void and a net amount of 0, and analytics stops counting the Reward", async () => {
    const owner = users.ownerB;
    const projectId = ids.p3.projectId;
    const summary = () =>
      ok(owner, "analytics.summary", projectId, {
        programId: ids.p3.programId,
      });
    const reward = () =>
      ok(owner, "rewards.getById", projectId, { id: ids.p3.earnedRewardId });
    expect(await reward()).toMatchObject({
      amountMinor: 100n,
      netAmountMinor: 100n,
      void: null,
    });
    const before = await summary();
    const input = {
      rewardId: ids.p3.earnedRewardId,
      operationKey: "console-void",
      reasonCode: "fraud",
      reason: "Fraudulent signup",
    };
    const voided = await ok(owner, "rewards.void", projectId, input);
    // A retry with the same key returns the same void.
    expect(await ok(owner, "rewards.void", projectId, input)).toEqual(voided);
    expect(await summary()).toEqual({
      ...before,
      earnedRewards: before.earnedRewards - 1,
    });
    expect(await reward()).toMatchObject({
      amountMinor: 100n,
      netAmountMinor: 0n,
      void: {
        reasonCode: "fraud",
        reason: "Fraudulent signup",
        actor: `user:${owner.userId}`,
      },
    });
  });
});

describe("Console actor provenance on PostgreSQL", () => {
  it("stores the Console user as the author of Project policies and benefit terms", async () => {
    const admin = users.adminA;
    const created = await ok(admin, "project.create", undefined, {
      name: "Authored Project",
      url: "https://example.test",
    });
    const published = await ok(
      admin,
      "benefitRules.publishTerms",
      ids.p1.projectId,
      {
        ruleId: ids.p1.signupRuleId,
        terms,
      },
    );
    const author = `user:${admin.userId}`;
    const pairs = [created, created.sandbox];
    expect(
      await sql`SELECT author FROM attribution_policy_version WHERE project_id IN ${sql(pairs.map((project) => project.id))}`,
    ).toEqual(pairs.map(() => ({ author })));
    expect(
      await sql`SELECT author FROM reward_terms_version WHERE id = ${published.termsVersionId}`,
    ).toEqual([{ author }]);
  });
});

// The enroll form names the participant by the tenant's (kind, externalId)
// and resolves it or creates it in the route's Project.
describe("Console enroll on PostgreSQL", () => {
  const participantRow = (id: string) =>
    sql<
      {
        project_id: string;
        kind: string;
        external_id: string | null;
        provenance: unknown;
      }[]
    >`SELECT project_id, kind, external_id, provenance FROM participant WHERE id = ${id}`;

  it("creates a participant with another Project's external ID only in the route's Project", async () => {
    const admin = users.adminA;
    const request = {
      participant: {
        kind: "individual",
        externalId: ids.p2.referrerExternalId,
      },
      programId: ids.p1.programId,
    };
    const before = await checksumsOutside(ids.p1.projectId);
    const enrolled = await ok(
      admin,
      "referrers.enroll",
      ids.p1.projectId,
      request,
    );
    expect(enrolled.participantId).not.toBe(ids.p2.referrerParticipantId);
    expect(await participantRow(enrolled.participantId)).toEqual([
      {
        project_id: ids.p1.projectId,
        kind: "individual",
        external_id: ids.p2.referrerExternalId,
        provenance: {
          principal: `user:${admin.userId}`,
          operation: "enrollParticipant",
        },
      },
    ]);
    // A retry resolves the same participant and returns the same enrollment.
    expect(
      await ok(admin, "referrers.enroll", ids.p1.projectId, request),
    ).toEqual(enrolled);
    expect(await checksumsOutside(ids.p1.projectId)).toEqual(before);
    const detail = await ok(admin, "participants.getById", ids.p1.projectId, {
      id: enrolled.participantId,
    });
    expect(detail.enrollments.map(({ id }) => id)).toEqual([
      enrolled.enrollmentId,
    ]);
    const listed = await ok(admin, "participants.getAll", ids.p1.projectId, {
      kind: "individual",
    });
    expect(listed).toContainEqual(
      expect.objectContaining({
        id: enrolled.participantId,
        isReferrer: true,
        isReferee: false,
      }),
    );
    expect(listed.map(({ kind }) => kind)).toEqual(
      listed.map(() => "individual"),
    );
  });

  it("resolves the Project's existing participant without a new row", async () => {
    const participantCount = async () =>
      (
        await sql<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM participant`
      )[0]?.count;
    const before = await participantCount();
    const enrolled = await ok(
      users.adminA,
      "referrers.enroll",
      ids.p1.projectId,
      {
        participant: {
          kind: "individual",
          externalId: ids.p1.refereeExternalId,
        },
        programId: ids.p1.programId,
      },
    );
    expect(enrolled.participantId).toBe(ids.p1.refereeParticipantId);
    expect(await participantCount()).toBe(before);
  });

  // The Program actions of one participant name it by the RefRef ID from the
  // Console lists.
  it("enrolls a listed participant by its RefRef ID and creates no participant", async () => {
    const [listed] = await db
      .insert(schema.participant)
      .values({
        projectId: ids.p1.projectId,
        kind: "group",
        externalId: "listed-group",
        provenance: { principal: "system:seed", operation: "test" },
      })
      .returning();
    if (!listed) throw new Error("Participant insert returned no row.");
    const before = await checksumsOutside(ids.p1.projectId);
    const participantCount = async () =>
      (
        await sql<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM participant`
      )[0]?.count;
    const count = await participantCount();
    const request = { participantId: listed.id, programId: ids.p1.programId };
    const enrolled = await ok(
      users.adminA,
      "referrers.enrollById",
      ids.p1.projectId,
      request,
    );
    expect(enrolled).toMatchObject({
      participantId: listed.id,
      programId: ids.p1.programId,
      endsAt: null,
    });
    // A retry returns the open enrollment.
    expect(
      await ok(users.adminA, "referrers.enrollById", ids.p1.projectId, request),
    ).toEqual(enrolled);
    expect(await checksumsOutside(ids.p1.projectId)).toEqual(before);
    expect(await participantCount()).toBe(count);
  });
});
