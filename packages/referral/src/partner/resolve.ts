import {
  referralCodeResolutionSchema, resolveReferralRequestSchema, type ReferralCodeResolution,
} from "@refref/api-contracts/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import type { Database } from "@refref/coredb/effect";
import { utcNotAfter, type PartnerKey } from "@refref/types";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Effect } from "effect";
import { participantByRef, type Participant } from "../participants.js";
import { fail, ReferralError, transaction, type Transaction } from "../service.js";
import { currentTermsId, requireOwner } from "./membership.js";
import { bounds, discountValid, inPeriod, lockedEconomics, utc } from "./program-policy.js";
import { partnerKeyMember, partnerPrincipal, purchaseDomain, requireTenantIdentity } from "./scope.js";

// Preserve the distinction on the partner wire without expanding native error codes.
export class EligibilityError extends ReferralError {
  constructor(readonly reason: "missing" | "inactive" | "self" | "claimed", message: string) {
    super({ code: reason === "missing" ? "not_found" : "conflict", message });
  }
}

export async function checkAcceptance(tx: Transaction, program: typeof p.program.$inferSelect, participantId: string,
  userId: string, acceptedBy?: string) {
  const a = p.acceptance;
  const accepted = (termsId?: string) => tx.select({ at: utc<string>(a.createdAt) }).from(a).where(and(
    eq(a.projectId, program.projectId), eq(a.programId, program.id), eq(a.participantId, participantId),
    eq(a.userId, userId), termsId === undefined ? undefined : eq(a.termsId, termsId),
  )).limit(1);
  // Closing enrollment does not waive a previous participant's consent. An
  // administrative enrollment alone, however, was never a personal acceptance.
  if (!program.selfService && !(await accepted()).length) return;
  const termsId = await currentTermsId(tx, program);
  const [consent] = termsId ? await accepted(termsId) : [];
  if (!consent || (acceptedBy && !utcNotAfter(consent.at, acceptedBy))) fail("conflict", "Current acceptance required.");
}

export async function checkBuyer(
  tx: Transaction, projectId: string, customerExternalId: string, referrerId: string,
  kind: "individual" | "group", ingress: "partner" | "mixed", firstPaidOnly: boolean, lockedBuyer?: Participant,
) {
  // Current and retired IDs address the same party, scoped to exactly one
  // kind. A verified owner is unique per project and participant.
  const buyer = lockedBuyer ?? await participantByRef(tx, projectId, { kind, externalId: customerExternalId });
  if (!buyer) {
    if (ingress === "mixed") fail("conflict", "Unmapped buyer.");
    return; // A preview never creates the first checkout's participant.
  }
  if (buyer.id === referrerId) throw new EligibilityError("self", "Self-referral is not eligible");
  if (kind === "group") {
    if (buyer.externalId !== customerExternalId) fail("conflict", "Unverified tenant.");
    await requireTenantIdentity(tx, projectId, buyer.id, customerExternalId);
  }
  const { purchaseScope: scope, firstClaim } = p;
  let subject: string | undefined;
  if (ingress === "mixed") {
    subject = await purchaseDomain(tx, projectId, buyer.id, "partner");
    if (subject === undefined) fail("conflict", "Unmapped buyer.");
    if (lockedBuyer && firstPaidOnly) {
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

export function resolveReferralCode(key: PartnerKey, input: unknown):
  Effect.Effect<ReferralCodeResolution, ReferralError | EligibilityError, Database> {
  const { grant, issuedBy } = key;
  const { projectId } = grant;
  return transaction(partnerPrincipal(key), projectId, async tx => {
    if (!grant.actions.includes("resolve") || !grant.programId || !await partnerKeyMember(tx, issuedBy, grant))
      fail("forbidden", "Partner key not allowed.");
    const request = resolveReferralRequestSchema.safeParse(input);
    if (!request.success) fail("invalid", "Invalid request body");
    const { productId, programId, code, customerExternalId } = request.data;
    if (projectId !== productId || grant.programId !== programId) fail("forbidden", "Partner key not allowed.");

    const [row] = await tx.select({ program: p.program, ...bounds(p.program), codeId: p.code.id, active: p.code.isActive,
      participantId: p.code.participantId }).from(p.code)
      .innerJoin(p.program, and(eq(p.program.projectId, p.code.projectId), eq(p.program.id, p.code.programId)))
      .where(and(eq(p.code.projectId, projectId), eq(p.code.programId, programId), eq(p.code.code, code))).for("share");
    if (!row) throw new EligibilityError("missing", "Referral code not found");
    const { program, participantId } = row;
    const [clock] = await tx.execute<{ now: string }>(sql`SELECT ${utc<string>(sql`clock_timestamp()`)} AS now`);
    if (!row.active || program.status !== "active" || !inPeriod(clock!.now, row))
      throw new EligibilityError("inactive", "Referral code is inactive");
    const { validityDays, ...terms } = await lockedEconomics(tx, program);
    if (!discountValid(clock!.now, row.startDate, validityDays))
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
