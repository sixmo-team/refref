import { randomUUID } from "node:crypto";
import { consoleContracts, partnerRewardConfig, portalLegacyEconomics, portalTermsSnapshot, type ConsoleRequest } from "@refref/api-contracts/apps/v1";
import { partnerOfferTerms } from "@refref/api-contracts/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import { referralIdentifierSchema } from "@refref/types";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { serverNow } from "../programs.js";
import { buyerDiscount, matchingApproval } from "./program-policy.js";
import { fail, operation, type Principal, type Transaction } from "../service.js";
import {
  activeAt, currentTermsId, enrollProgram, latestTerms, partnerEffectiveRules, partnerTermsFingerprint,
  requirePerson, verifyOwnership,
} from "./membership.js";

export const project = { projectId: referralIdentifierSchema };
const programs = p.program;
const fields = {
  programId: programs.id, name: programs.name, mode: programs.mode, status: programs.status,
  enabled: programs.selfService, startDate: programs.startDate, endDate: programs.endDate, version: programs.version,
};

// An HTTP role check is not a grant for a later transaction. Serialize role
// removal with writes; never accept an actor or a workspace from a form.
function merchant<S extends z.ZodType<{ projectId: string }>, A>(
  adminOnly: boolean, contract: S, work: (tx: Transaction, input: z.output<S>, actor: Principal) => Promise<A>,
) {
  return (principal: Principal, input: unknown) => operation(contract, principal, input, async (tx, body) => {
    if (principal.kind !== "user") fail("forbidden", "Authorized workspace session required.");
    const m = schema.workspaceMember;
    const [access] = await tx.select({ id: m.id }).from(m).where(and(
      eq(m.workspaceId, principal.workspaceId), eq(m.userId, principal.id), inArray(m.role, adminOnly ? ["owner", "admin"] : ["owner", "admin", "member"]),
    )).for("share");
    if (!access) fail("forbidden", "Authorized workspace session required.");
    await requirePerson(tx, principal.id);
    return work(tx, body, principal);
  });
}

export function admin<S extends z.ZodType<{ projectId: string }>, A>(
  contract: S, work: (tx: Transaction, input: z.output<S>, actor: Principal) => Promise<A>,
) {
  return merchant(true, contract, work);
}

export function member<S extends z.ZodType<{ projectId: string }>, A>(
  contract: S, work: (tx: Transaction, input: z.output<S>, actor: Principal) => Promise<A>,
) {
  return merchant(false, contract, work);
}

export function scope(projectId: string, programId: string) {
  return and(eq(programs.projectId, projectId), eq(programs.id, programId));
}
export async function readProgram(tx: Transaction, projectId: string, programId: string, lock: "share" | "update") {
  const [row] = await tx.select().from(programs).where(scope(projectId, programId)).for(lock);
  if (!row) fail("not_found", "Partner program not found.");
  return row;
}

const linkedReferrals = and(eq(p.referral.projectId, programs.projectId), eq(p.referral.programId, programs.id));
const programOrder = [asc(programs.name), asc(programs.id)];

export const partnerCatalog = member(consoleContracts["partner.catalog"].request.extend(project),
  (tx, { projectId }) => tx.select({
    id: programs.id, name: programs.name, templateId: programs.templateId, mode: programs.mode,
    status: programs.status, referrals: count(p.referral.id),
  }).from(programs).leftJoin(p.referral, linkedReferrals)
    .where(eq(programs.projectId, projectId)).groupBy(programs.id).orderBy(...programOrder));

export const listPartnerPrograms = admin(consoleContracts["partner.list"].request.extend(project),
  (tx, { projectId }) => tx.select({ ...fields, referralCount: count(p.referral.id) })
    .from(programs).leftJoin(p.referral, linkedReferrals)
    .where(eq(programs.projectId, projectId)).groupBy(programs.id).orderBy(...programOrder));

// F publications without a reconstructed review retain their original
// rewardConfig and commission. Project only the published calculation inputs.
const historicalPublication = z.strictObject({
  commission: portalLegacyEconomics.shape.commission.unwrap(),
  rewardConfig: z.object({
    firstPaidOnly: partnerRewardConfig.shape.firstPaidOnly,
    referrer: partnerRewardConfig.shape.referrer.unwrap().strip().optional(),
    referee: partnerRewardConfig.shape.referee.unwrap().strip().optional(),
  }),
});

export function consentEconomics(mode: typeof programs.$inferSelect.mode, economics: unknown) {
  if (mode !== "offer") {
    if (economics && typeof economics === "object" && "rewardConfig" in economics) {
      const edition = historicalPublication.safeParse(economics).data;
      if (edition) {
        const { firstPaidOnly, referrer, referee } = edition.rewardConfig;
        return { commission: edition.commission, firstPaidOnly, currency: referee?.currency ?? referrer?.currency,
          ...(referee && { buyerDiscount: buyerDiscount(referee), validityDays: referee.validityDays ?? null }) };
      }
    }
    return portalLegacyEconomics.parse(economics);
  }
  const reviewed = partnerOfferTerms.safeParse(economics);
  if (!reviewed.success) fail("conflict", "Review the offer terms before enrollment.");
  const { meteroidOfferCode, ...terms } = reviewed.data;
  return { ...terms, buyerOffer: meteroidOfferCode !== null };
}

export const partnerSettings = admin(consoleContracts["partner.settings"].request.extend(project),
  async (tx, { projectId, programId }) => {
    const program = await readProgram(tx, projectId, programId, "share");
    const rules = await partnerEffectiveRules(tx, projectId, programId);
    const fingerprint = partnerTermsFingerprint(program, rules);
    const latest = await latestTerms(tx, program, rules, true);
    const { name, mode, status, startDate, endDate, version, approvedEconomics, selfService: enabled } = program;
    return {
      programId, name, mode, status, startDate, endDate, version, enabled, fingerprint,
      economics: approvedEconomics === null ? null : consentEconomics(mode, approvedEconomics),
      effectiveRules: portalTermsSnapshot.shape.effectiveRules.parse(rules),
      termsId: latest?.id ?? null, body: latest?.body ?? null, publishedAt: latest?.createdAt ?? null,
      current: !!latest?.matches && latest.fingerprint === fingerprint,
    };
  });

/** A retry can carry the pointer from before our own successful publication. */
function publication(input: ConsoleRequest<"partner.publish">, fingerprint: string,
  latest: { id: string; body: string | null; matches: boolean | null; fingerprint: string } | undefined) {
  if (input.termsFingerprint !== fingerprint) return "changed";
  if (latest?.matches && latest.fingerprint === fingerprint && latest.body === input.body) return "repeat";
  return input.expectedTermsId === (latest?.id ?? null) ? "publish" : "changed";
}

export const publishPartnerTerms = admin(consoleContracts["partner.publish"].request.extend(project),
  async (tx, input, actor) => {
    const { projectId, programId, expectedTermsId } = input;
    const program = await readProgram(tx, projectId, programId, "update");
    if (expectedTermsId) {
      const [known] = await tx.select({ id: p.terms.id }).from(p.terms).where(and(
        eq(p.terms.id, expectedTermsId), eq(p.terms.projectId, projectId), eq(p.terms.programId, programId),
      ));
      if (!known) fail("not_found", "Publication not found.");
    }
    const rules = await partnerEffectiveRules(tx, projectId, programId);
    const fingerprint = partnerTermsFingerprint(program, rules);
    if (program.status !== "active" || !await matchingApproval(tx, program, fingerprint))
      fail("conflict", "Review the program economics before publishing terms.");
    if (program.mode === "offer") consentEconomics(program.mode, program.approvedEconomics);
    const latest = await latestTerms(tx, program, rules, true);
    const action = publication(input, fingerprint, latest);
    if (action === "changed") fail("conflict", "Review the latest rules, dates and terms before publishing.");
    if (action === "repeat" && latest) return { termsId: latest.id };
    const config = program.config;
    if (config != null && (typeof config !== "object" || Array.isArray(config) ||
      ("selfService" in config && config.selfService != null &&
        (typeof config.selfService !== "object" || Array.isArray(config.selfService)))))
      fail("conflict", "Invalid program settings. Repair the enrollment configuration first.");
    const termsId = randomUUID();
    // Copy dates inside PostgreSQL: Date would round an imported microsecond.
    const selected = scope(projectId, programId);
    await tx.insert(p.terms).values({
      id: termsId, projectId, programId, version: program.version, mode: program.mode,
      fingerprint, body: input.body, economics: program.approvedEconomics, effectiveRules: rules,
      startDate: sql`(select ${programs.startDate} from ${programs} where ${selected})`,
      endDate: sql`(select ${programs.endDate} from ${programs} where ${selected})`,
      publishedBy: actor.id,
      createdAt: latest ? sql`greatest(clock_timestamp(), (select ${p.terms.createdAt} + interval '1 microsecond'
        from ${p.terms} where ${p.terms.id}=${latest.id}))` : sql`clock_timestamp()`,
    });
    await tx.update(programs).set({
      revision: program.revision + 1, updatedAt: sql`clock_timestamp()`,
      config: sql`jsonb_set(coalesce(${programs.config}, '{}'::jsonb), '{selfService}',
        coalesce(nullif(${programs.config}->'selfService','null'::jsonb),'{}'::jsonb)
        || jsonb_build_object('termsId', ${termsId}::text, 'enabled', ${programs.selfService}))`,
    }).where(selected);
    return { termsId };
  });

export const setPartnerSelfService = admin(consoleContracts["partner.selfService"].request.extend(project),
  async (tx, { projectId, programId, enabled }) => {
    const program = await readProgram(tx, projectId, programId, "update");
    if (enabled && (!await currentTermsId(tx, program) || !activeAt(program, await serverNow(tx))))
      fail("conflict", "An active program and matching published terms are required.");
    if (enabled && program.mode === "offer") consentEconomics(program.mode, program.approvedEconomics);
    if (enabled !== program.selfService) await tx.update(programs).set({
      selfService: enabled, revision: program.revision + 1, updatedAt: sql`clock_timestamp()`,
      // The legacy GET exposes this nested F flag. Keep it a projection, never
      // a second source of authority. Closing must work even before publication.
      config: sql`case when jsonb_typeof(${programs.config}->'selfService')='object'
        then jsonb_set(${programs.config}, '{selfService,enabled}', to_jsonb(${enabled}::boolean))
        else ${programs.config} end`,
    }).where(scope(projectId, programId));
    return { enabled };
  });

export const verifyPartnerOwnership = admin(consoleContracts["partner.verifyOwnership"].request.extend(project),
  async (tx, { projectId, participantId, ownerUserId, evidence }, actor) => {
    await verifyOwnership(tx, { projectId, participantId, userId: ownerUserId, actorId: actor.id, evidence });
    return { participantId, verified: true as const };
  });

export const enrollPartnerReferrer = admin(consoleContracts["partner.enrollReferrer"].request.extend(project),
  async (tx, { projectId, programId, ownerUserId, evidence }, actor) => {
    await requirePerson(tx, ownerUserId);
    if (actor.id === ownerUserId) fail("forbidden", "Independent verification required.");
    const { participantId, codeId } = await enrollProgram(tx, actor.workspaceId, projectId, programId, ownerUserId,
      { kind: "admin", actorId: actor.id, evidence });
    const [issued] = await tx.select({ code: p.code.code, isActive: p.code.isActive }).from(p.code)
      .where(and(eq(p.code.projectId, projectId), eq(p.code.id, codeId)));
    if (!issued) throw new Error("Enrollment did not produce a code.");
    return { participantId, codeId, ...issued };
  });

export const setPartnerCodeActive = admin(consoleContracts["partner.setCodeActive"].request.extend(project),
  async (tx, { projectId, codeId, isActive }) => {
    const [code] = await tx.update(p.code).set({ isActive, updatedAt: sql`clock_timestamp()` })
      .where(and(eq(p.code.projectId, projectId), eq(p.code.id, codeId)))
      .returning({ codeId: p.code.id, isActive: p.code.isActive });
    if (!code) fail("not_found", "Partner code not found.");
    return code;
  });
