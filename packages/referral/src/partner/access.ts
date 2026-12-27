import { legacyProgramSchema } from "@refref/api-contracts/v1";
import { partnerSchema as partner, settlementSchema as s } from "@refref/coredb";
import { legacyWidgetConfigSchema, type PartnerGrant, type PartnerKey } from "@refref/types";
import { and, eq, sql } from "drizzle-orm";
import { serverNow } from "../programs.js";
import { fail, ReferralError, transaction, type Transaction } from "../service.js";
import { activeAt, currentTermsId } from "./membership.js";
import { approvedEconomics } from "./program-policy.js";
import { partnerKeyMember } from "./scope.js";
import { hasOfferAccess } from "./offer-access.js";
import { orderedChannels } from "./design.js";

export async function publishedProgram(tx: Transaction, projectId: string, programId: string) {
  const [program] = await tx.select().from(partner.program).where(and(
    eq(partner.program.projectId, projectId), eq(partner.program.id, programId),
  )).for("share");
  if (!program || program.mode === "offer" || !activeAt(program, await serverNow(tx))) return;
  // Active classic campaigns can predate publication. Never treat a disabled
  // or superseded publication as such a campaign.
  const config = program.config;
  const enrollment = config && typeof config === "object" && "selfService" in config
    ? config.selfService : undefined;
  if (program.selfService) {
    if (enrollment && typeof enrollment === "object" && "enabled" in enrollment && enrollment.enabled !== true) return;
    if (!(await currentTermsId(tx, program))) return;
  } else {
    if (program.mode !== "classic" || program.serverTracking || enrollment !== undefined) return;
    const [prior] = await tx.select({ id: partner.terms.id }).from(partner.terms).where(and(
      eq(partner.terms.projectId, projectId), eq(partner.terms.programId, programId),
    )).limit(1);
    if (prior) return;
  }
  return program;
}

export async function canIssuePartnerKey(tx: Transaction, userId: string, grant: PartnerGrant) {
  if (!(await partnerKeyMember(tx, userId, grant))) return false;
  if (grant.programId === null) return grant.actions.length === 1 && grant.actions[0] === "classic";
  if (!grant.actions.length || grant.actions.includes("classic")) return false;
  if (grant.actions.includes("landing:read")) {
    return grant.actions.length === 1 && !!await publishedProgram(tx, grant.projectId, grant.programId);
  }
  if (grant.actions.includes("adjust")) {
    if (grant.actions.length !== 1) return false;
    const a = s.adjustmentAdmission;
    const [approved] = await tx.select({ version: a.version }).from(a)
      .where(and(eq(a.projectId, grant.projectId), eq(a.programId, grant.programId))).limit(1);
    return !!approved;
  }
  if (grant.actions.some(action => action !== "resolve" && action !== "purchase"))
    return hasOfferAccess(tx, grant);

  const { projectId, programId } = grant;
  const { program: g, orderEvidence: proof, event: e, purchase: b } = partner;
  const [program] = await tx.select().from(g).where(and(eq(g.projectId, projectId), eq(g.id, programId))).for("share");
  if (!program) return false;
  const purchaseOnly = grant.actions.length === 1 && grant.actions[0] === "purchase";
  // A private administrator enrollment needs no public page. Resolve checks
  // each owner's consent; issuance checks the same financial review as checkout.
  if (program.mode === "frozen" && program.serverTracking && program.status === "active") {
    const now = await serverNow(tx);
    if (activeAt(program, now) || (purchaseOnly && program.endDate && program.endDate < now)) {
      try {
        await approvedEconomics(tx, projectId, programId);
        return true;
      } catch (error) {
        if (!(error instanceof ReferralError) || error.code !== "conflict") throw error;
      }
    }
  }
  if (!purchaseOnly) return false;
  // A superseded or archived program may still owe a verified order or a
  // lost ACK. Unknown imported events cannot be retried by recordMinorPurchase.
  const [order] = await tx.select({ id: proof.orderId }).from(proof)
    .where(and(eq(proof.projectId, projectId), eq(proof.programId, programId))).limit(1);
  if (order) return true;
  const [receipt] = await tx.select({ id: b.id }).from(b)
    .innerJoin(e, and(eq(e.projectId, b.projectId), eq(e.programId, b.programId), eq(e.id, b.eventId)))
    .where(and(eq(b.projectId, projectId), eq(b.programId, programId), eq(b.mode, "frozen"),
      eq(e.profile, "partner"), eq(e.transport, "api"), eq(e.outcome, "processed"),
      sql`jsonb_typeof(${e.ruleSnapshot}->'inputTimestamp') = 'string'`)).limit(1);
  return !!receipt;
}

/** A verified partner key is not a native API principal. Construct a
 * single-project principal only for this transaction's ownership checks. */
export function readPartnerProgram({ id, grant, issuedBy }: PartnerKey, programId: string) {
  const { workspaceId, environment, projectId } = grant;
  return transaction({ kind: "api_key", id, workspaceId, environment, projectIds: [projectId] }, projectId, async tx => {
    if (grant.programId !== null || grant.actions.length !== 1 || grant.actions[0] !== "classic" ||
        !(await partnerKeyMember(tx, issuedBy, grant))) fail("forbidden", "Partner key not allowed.");
    const program = await publishedProgram(tx, projectId, programId);
    if (!program) fail("not_found", "Program not found");
    const { templateId, name, status, startDate, endDate, config, createdAt, updatedAt } = program;
    const data = legacyProgramSchema.parse({
      id: program.id, productId: projectId, programTemplateId: templateId, name, status,
      startDate: startDate?.toISOString() ?? null, endDate: endDate?.toISOString() ?? null,
      config, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(),
    });
    // Only participant-bound widget init may issue a referral link. An old
    // program may already contain another participant's URL.
    const design = data.config?.widgetConfig;
    if (data.config && design && typeof design === "object") {
      const current = legacyWidgetConfigSchema.safeParse(design).data;
      const order = config && typeof config === "object" && "widgetChannelOrder" in config ? config.widgetChannelOrder : null;
      data.config.widgetConfig = { ...design,
        ...(current && { enabledPlatforms: orderedChannels(current, order).enabledPlatforms }),
        ...("referralLink" in design && { referralLink: "" }) };
    }
    return data;
  });
}
