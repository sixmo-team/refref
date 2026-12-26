import {
  referralCodeResolutionSchema, resolveReferralRequestSchema, type ReferralCodeResolution,
} from "@refref/api-contracts/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import type { Database } from "@refref/coredb/effect";
import type { PartnerKey } from "@refref/types";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { Effect } from "effect";
import { participantByRef } from "../participants.js";
import { serverNow } from "../programs.js";
import { fail, ReferralError, transaction, type Transaction } from "../service.js";
import { activeAt, currentTermsId, requireOwner } from "./membership.js";
import { approvedEconomics } from "./program-policy.js";
import { partnerKeyMember, requireTenantIdentity } from "./scope.js";

// Preserve the distinction on the partner wire without expanding native error codes.
export class EligibilityError extends ReferralError {
  constructor(readonly reason: "missing" | "inactive" | "self" | "claimed", message: string) {
    super({ code: reason === "missing" ? "not_found" : "conflict", message });
  }
}

export async function checkAcceptance(tx: Transaction, program: typeof p.program.$inferSelect, participantId: string,
  userId: string, acceptedBy?: Date) {
  const a = p.acceptance;
  const accepted = (termsId?: string) => tx.select({ id: a.id }).from(a).where(and(
    eq(a.projectId, program.projectId), eq(a.programId, program.id), eq(a.participantId, participantId),
    eq(a.userId, userId), termsId === undefined ? undefined : eq(a.termsId, termsId),
    termsId && acceptedBy ? lte(a.createdAt, acceptedBy) : undefined,
  )).limit(1);
  // Closing enrollment does not waive a previous participant's consent. An
  // administrative enrollment alone, however, was never a personal acceptance.
  if (!program.selfService && !(await accepted()).length) return;
  const termsId = await currentTermsId(tx, program);
  if (!termsId || !(await accepted(termsId)).length) fail("conflict", "Current acceptance required.");
}

export async function checkBuyer(
  tx: Transaction, projectId: string, customerExternalId: string, referrerId: string,
  kind: "individual" | "group", ingress: "partner" | "mixed", firstPaidOnly: boolean, claim = false,
) {
  // Current and retired IDs address the same party, scoped to exactly one
  // kind. A verified owner is unique per project and participant.
  const buyer = await participantByRef(tx, projectId, { kind, externalId: customerExternalId });
  if (!buyer) {
    if (ingress === "mixed") fail("conflict", "Unmapped buyer.");
    return; // A preview never creates the first checkout's participant.
  }
  if (buyer.id === referrerId) throw new EligibilityError("self", "Self-referral is not eligible");
  if (kind === "group") {
    if (buyer.externalId !== customerExternalId) fail("conflict", "Unverified tenant.");
    await requireTenantIdentity(tx, projectId, buyer.id, customerExternalId);
  }
  const { purchaseScope: scope, purchaseDomain: domain, firstClaim } = p;
  let subject: string | undefined;
  if (ingress === "mixed") {
    const [mapped] = await tx.select({ id: domain.id }).from(scope)
      .innerJoin(domain, and(eq(domain.projectId, scope.projectId), eq(domain.id, scope.domainId)))
      .where(and(eq(scope.projectId, projectId), eq(scope.participantId, buyer.id), eq(domain.engine, "partner")));
    if (!mapped) fail("conflict", "Unmapped buyer.");
    subject = mapped.id;
    if (claim && firstPaidOnly) {
      // Different participant aliases can name one approved economic subject.
      // Read the claim after the domain lock, never in the locking statement.
      const key = JSON.stringify(["partner.first", projectId, subject]);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    }
    const [self] = await tx.select({ id: scope.participantId }).from(scope).where(and(
      eq(scope.projectId, projectId), eq(scope.domainId, subject), eq(scope.participantId, referrerId),
    ));
    if (self) throw new EligibilityError("self", "Self-referral is not eligible");
  }
  if (firstPaidOnly) {
    const claimedBy = subject === undefined ? eq(firstClaim.buyerId, buyer.id) :
      inArray(firstClaim.buyerId, tx.select({ id: scope.participantId }).from(scope)
        .where(and(eq(scope.projectId, projectId), eq(scope.domainId, subject))));
    const [prior] = await tx.select({ id: firstClaim.eventId }).from(firstClaim)
      .where(and(eq(firstClaim.projectId, projectId), claimedBy)).limit(1);
    if (prior) throw new EligibilityError("claimed", "First purchase already claimed");
  }
}

export function resolveReferralCode({ id, grant, issuedBy }: PartnerKey, input: unknown):
  Effect.Effect<ReferralCodeResolution, ReferralError | EligibilityError, Database> {
  const { workspaceId, environment, projectId } = grant;
  return transaction({ kind: "api_key", id, workspaceId, environment, projectIds: [projectId] }, projectId, async tx => {
    if (!grant.actions.includes("resolve") || !grant.programId || !await partnerKeyMember(tx, issuedBy, grant))
      fail("forbidden", "Partner key not allowed.");
    const request = resolveReferralRequestSchema.safeParse(input);
    if (!request.success) fail("invalid", "Invalid request body");
    const { productId, programId, code, customerExternalId } = request.data;
    if (projectId !== productId || grant.programId !== programId) fail("forbidden", "Partner key not allowed.");

    const [row] = await tx.select({ program: p.program, codeId: p.code.id, active: p.code.isActive,
      participantId: p.code.participantId }).from(p.code)
      .innerJoin(p.program, and(eq(p.program.projectId, p.code.projectId), eq(p.program.id, p.code.programId)))
      .where(and(eq(p.code.projectId, projectId), eq(p.code.programId, programId), eq(p.code.code, code))).for("share");
    if (!row) throw new EligibilityError("missing", "Referral code not found");
    const { program, participantId } = row;
    const now = await serverNow(tx);
    if (!row.active || !activeAt(program, now)) throw new EligibilityError("inactive", "Referral code is inactive");
    const { validityDays, ...terms } = await approvedEconomics(tx, projectId, programId);
    if (validityDays !== null && (!program.startDate || now.getTime() > program.startDate.getTime() + validityDays * 86_400_000))
      throw new EligibilityError("inactive", "Discount validity has ended or is not configured");

    const { participant, participantRekey: retired } = schema;
    const [owner] = await tx.select({ userId: p.owner.userId, externalId: participant.externalId,
      priorId: retired.previousExternalId, kind: p.projectPolicy.customerKind, ingress: p.projectPolicy.ingress })
      .from(p.owner)
      .innerJoin(p.projectPolicy, eq(p.projectPolicy.projectId, p.owner.projectId))
      .innerJoin(participant, and(eq(participant.projectId, p.owner.projectId), eq(participant.id, p.owner.participantId)))
      .leftJoin(retired, and(eq(retired.projectId, projectId), eq(retired.kind, "individual"),
        eq(retired.participantId, participantId), eq(retired.previousExternalId, customerExternalId)))
      .where(and(eq(p.owner.projectId, projectId), eq(p.owner.participantId, participantId)));
    if (!owner || !owner.externalId.trim()) fail("conflict", "Verified ownership required.");
    await requireOwner(tx, owner.userId, projectId);
    await checkAcceptance(tx, program, participantId, owner.userId);
    // Raw external IDs are a self check even across the group/person boundary,
    // not permission to merge a customer with a RefRef login of the same name.
    if (owner.externalId === customerExternalId || owner.priorId !== null)
      throw new EligibilityError("self", "Self-referral is not eligible");
    await checkBuyer(tx, projectId, customerExternalId, participantId, owner.kind, owner.ingress, terms.firstPaidOnly);
    const result = referralCodeResolutionSchema.safeParse({ ...terms, productId, programId,
      codeId: row.codeId, canonicalCode: code, referrerParticipantId: participantId });
    if (!result.success) fail("conflict", "Invalid approved conditions.");
    return result.data;
  }, { isolationLevel: "repeatable read" });
}
