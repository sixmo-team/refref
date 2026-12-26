import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { matchesPurchaseAck, minorPurchaseRequestSchema, minorPurchaseResponseSchema, type FrozenPurchase,
  type PurchaseAck, type PurchaseEventMetadataV2, type ReferralSnapshotV1 } from "@refref/api-contracts/v1";
import { partnerSchema as p } from "@refref/coredb";
import type { Database } from "@refref/coredb/effect";
import type { PartnerKey } from "@refref/types";
import { and, eq, sql } from "drizzle-orm";
import type { Effect } from "effect";
import { ensureParticipants, lockCodeOwners, lockExternalIds, lockParty, participantByRef,
  updateParticipantProfile } from "../participants.js";
import { fail, parse, transaction, type Principal, type ReferralError, type Transaction } from "../service.js";
import { finishAdjustments } from "./adjustment-posting.js";
import { postFrozenCommissions } from "./commission.js";
import { definitionId } from "./events.js";
import { requireOwner } from "./membership.js";
import { lockOrder } from "./order.js";
import { approvedEconomics } from "./program-policy.js";
import { checkAcceptance, checkBuyer, EligibilityError } from "./resolve.js";
import { partnerKeyMember } from "./scope.js";

type Payment = typeof p.purchase.$inferSelect;
type Event = typeof p.event.$inferSelect;

// The API grant is the authority for a new subject in a dedicated project.
// A pre-existing group needs the imported mapping; never adopt by email or ID.
export async function buyerFor(tx: Transaction, principal: Principal, projectId: string, externalId: string) {
  const [policy] = await tx.select({ kind: p.projectPolicy.customerKind, ingress: p.projectPolicy.ingress })
    .from(p.projectPolicy).where(eq(p.projectPolicy.projectId, projectId));
  if (!policy) fail("forbidden", "No checkout policy.");
  const ref = { kind: policy.kind, externalId };
  await lockExternalIds(tx, projectId, [ref]);
  const existing = await participantByRef(tx, projectId, ref);
  if (!existing && policy.ingress === "mixed") fail("conflict", "Unmapped buyer.");
  const named = existing ?? (await ensureParticipants(tx, principal, projectId, "partner.purchase", [ref]))[0];
  const buyer = await lockParty(tx, projectId, named.id, "no key update");
  if (!existing) await tx.insert(p.identity).values({ ...ref, participantId: buyer.id, projectId,
    origin: ref.kind === "group" ? "tenant" : "classic" });
  return { buyer, policy };
}

/** Only original major/minor facts decide a retry. Preserve the full wire
 * timestamp: Date and even PostgreSQL can lose accepted fractional digits. */
function samePayment(previous: { purchase: Payment; event: Event }, buyerId: string,
  input: FrozenPurchase, metadata: PurchaseEventMetadataV2) {
  const { purchase, event } = previous;
  const proof = event.ruleSnapshot;
  return event.mode === "frozen" && event.profile === "partner" && event.transport === "api" && event.outcome === "processed" &&
    event.programId === input.programId && event.participantId === buyerId && purchase.buyerId === buyerId &&
    purchase.firstPaidOnly === metadata.referralSnapshot.firstPaidOnly && purchase.currency === metadata.currency &&
    purchase.paidMinor === BigInt(metadata.orderAmountMinor) && event.businessKey === metadata.orderId &&
    proof !== null && typeof proof === "object" && "inputTimestamp" in proof && proof.inputTimestamp === input.timestamp &&
    event.occurredAt?.getTime() === Date.parse(input.timestamp) && isDeepStrictEqual(event.metadata, metadata);
}

function withinWindow(accepted: Date, review: { approvedAt: Date; startDate: Date | null; endDate: Date | null }, days: number | null) {
  return accepted >= review.approvedAt && (!review.startDate || accepted >= review.startDate) &&
    (!review.endDate || accepted <= review.endDate) && (days === null || (review.startDate !== null &&
      Number.isSafeInteger(days) && days > 0 && accepted.getTime() <= review.startDate.getTime() + days * 86_400_000));
}

function submittedEconomics(snapshot: ReferralSnapshotV1, validityDays: number | null) {
  const { calculationVersion, firstPaidOnly, buyerDiscount, commission, pricing } = snapshot;
  return { calculationVersion, firstPaidOnly, buyerDiscount, commission, currency: pricing.currency, validityDays };
}

/** An accepted order that spans a policy change needs independent order
 * evidence. Do not select an arbitrary older rate by the caller's timestamp. */
async function approvedVersion(tx: Transaction, input: FrozenPurchase) {
  const { productId: projectId, programId, payload: { orderId, userId, referralSnapshot: snapshot } } = input;
  const { codeId, codeValue, referrerParticipantId } = snapshot.attribution;
  const accepted = new Date(snapshot.acceptedAt);
  const { code: c, program: g, owner: o, orderEvidence: a, programReview: r } = p;
  const [row] = await tx.select({ program: g, active: c.isActive, createdAt: c.createdAt, updatedAt: c.updatedAt, userId: o.userId })
    .from(g).innerJoin(c, and(eq(c.projectId, g.projectId), eq(c.programId, g.id)))
    .innerJoin(o, and(eq(o.projectId, g.projectId), eq(o.participantId, c.participantId)))
    .where(and(eq(g.projectId, projectId), eq(g.id, programId), eq(c.id, codeId), eq(c.code, codeValue),
      eq(c.participantId, referrerParticipantId))).for("share", { of: [g, c] });
  if (!row || row.createdAt > accepted) fail("conflict", "Invalid referral attribution.");
  const [evidence] = await tx.select({ snapshot: a.snapshot, externalId: a.externalId, closedAt: a.closedAt,
    programId: r.programId, version: r.version, economics: r.economics, startDate: r.startDate, endDate: r.endDate, approvedAt: r.approvedAt })
    .from(a).innerJoin(r, and(eq(r.projectId, a.projectId), eq(r.programId, a.programId), eq(r.version, a.version)))
    .where(and(eq(a.projectId, projectId), eq(a.orderId, orderId)));
  if (evidence) {
    const terms = evidence.economics;
    if (!terms || typeof terms !== "object" || !("validityDays" in terms) ||
      (terms.validityDays !== null && typeof terms.validityDays !== "number") ||
      evidence.programId !== programId || evidence.externalId !== userId || !isDeepStrictEqual(evidence.snapshot, snapshot) ||
      accepted > evidence.closedAt || !withinWindow(accepted, evidence, terms.validityDays) ||
      !isDeepStrictEqual(terms, submittedEconomics(snapshot, terms.validityDays)))
      fail("conflict", "Order differs from verified acceptance.");
    return evidence.version;
  }
  const { program } = row;
  if (!row.active || row.updatedAt > accepted || !program.approvedAt)
    fail("conflict", "Order requires confirmed acceptance.");
  const terms = await approvedEconomics(tx, projectId, programId);
  if (!withinWindow(accepted, { ...program, approvedAt: program.approvedAt }, terms.validityDays) ||
    !isDeepStrictEqual(terms, submittedEconomics(snapshot, terms.validityDays)))
    fail("conflict", "Unapproved economic terms.");
  await requireOwner(tx, row.userId, projectId);
  await checkAcceptance(tx, program, referrerParticipantId, row.userId, accepted);
  return program.version;
}

async function checkAttribution(tx: Transaction, input: FrozenPurchase, event: Event) {
  const { attribution: a } = input.payload.referralSnapshot;
  const r = p.referral;
  if (!event.referralId || event.codeId !== a.codeId) fail("conflict", "Missing purchase attribution.");
  const [row] = await tx.select({ id: r.id }).from(r).where(and(eq(r.id, event.referralId),
    eq(r.projectId, input.productId), eq(r.programId, input.programId), eq(r.externalId, input.payload.userId),
    eq(r.appliedCode, a.codeValue), eq(r.codeId, a.codeId), eq(r.referrerId, a.referrerParticipantId)));
  if (!row) fail("conflict", "Order attribution changed.");
  if (input.payload.referralSnapshot.firstPaidOnly) {
    const [claim] = await tx.select({ eventId: p.firstClaim.eventId }).from(p.firstClaim)
      .where(and(eq(p.firstClaim.projectId, input.productId), eq(p.firstClaim.buyerId, event.participantId!)));
    if (claim?.eventId !== event.id) fail("conflict", "Stored first-purchase claim differs.");
  }
}

async function insertSale(tx: Transaction, input: FrozenPurchase, buyerId: string,
  metadata: PurchaseEventMetadataV2, sourceNamespaceId: string, version: number) {
  const { productId: projectId, programId, payload } = input;
  const { orderId, currency, referralSnapshot: snapshot } = payload;
  const { codeId, codeValue, referrerParticipantId } = snapshot.attribution;
  const referralId = randomUUID();
  const eventId = randomUUID();
  const scope = { projectId, programId };
  const definition = await definitionId(tx, projectId, "purchase");
  await tx.insert(p.referral).values({ ...scope, id: referralId, externalId: payload.userId,
    referrerId: referrerParticipantId, codeId, appliedCode: codeValue });
  const [created] = await tx.insert(p.event).values({ ...scope, id: eventId, participantId: buyerId, codeId, referralId,
    definitionId: definition, mode: "frozen", profile: "partner", transport: "api", status: "processed", outcome: "processed",
    occurredAt: new Date(input.timestamp), businessKey: orderId, metadata,
    ruleSnapshot: { revision: version, rules: snapshot.commission.rules, inputTimestamp: input.timestamp } }).returning();
  if (!created) throw new Error("Missing accepted event");
  await tx.insert(p.purchase).values({ ...scope, id: randomUUID(), eventId, buyerId, sourceNamespaceId,
    resourceType: "order", externalResourceId: orderId, paidMinor: BigInt(payload.orderAmountMinor), currency,
    mode: "frozen", firstPaidOnly: snapshot.firstPaidOnly });
  if (snapshot.firstPaidOnly) await tx.insert(p.firstClaim).values({ projectId, buyerId, eventId });
  return created;
}

export function recordMinorPurchase(key: PartnerKey, raw: unknown):
  Effect.Effect<PurchaseAck, ReferralError | EligibilityError, Database> {
  const { grant, id, issuedBy } = key;
  const { environment, workspaceId, projectId } = grant;
  const principal: Principal = { id, kind: "api_key", environment, workspaceId, projectIds: [projectId] };
  return transaction(principal, projectId, async tx => {
    if (!grant.actions.includes("purchase") || !grant.programId || !await partnerKeyMember(tx, issuedBy, grant))
      fail("forbidden", "Partner purchase grant required.");
    const input = parse(minorPurchaseRequestSchema, raw);
    if (projectId !== input.productId || input.programId !== grant.programId) fail("forbidden", "Unexpected purchase scope.");
    const { userId, customer, orderId, orderAmountMinor, currency, referralSnapshot } = input.payload;
    const { referrerParticipantId, codeId } = referralSnapshot.attribution;
    const { buyer, policy } = await buyerFor(tx, principal, projectId, userId);
    await lockCodeOwners(tx, projectId, [referrerParticipantId]);
    const { sourceNamespaceId, previous } = await lockOrder(tx, projectId, orderId);
    const metadata: PurchaseEventMetadataV2 = { schemaVersion: 2, source: "api", orderId, orderAmountMinor, currency, referralSnapshot };
    let event: Event;
    if (previous) {
      if (!samePayment(previous, buyer.id, input, metadata)) fail("conflict", "Order retry differs from the original.");
      event = previous.event;
      await checkAttribution(tx, input, event);
    } else {
      const self = await participantByRef(tx, projectId, { kind: "individual", externalId: userId });
      if (self?.id === referrerParticipantId) throw new EligibilityError("self", "Self-referral is not eligible");
      await checkBuyer(tx, projectId, userId, referrerParticipantId, policy.kind, policy.ingress, referralSnapshot.firstPaidOnly, true);
      // Every offer uses this same buyer lock. A retry of an existing order
      // above still receives its original ACK after a change of policy.
      if (policy.kind === "group") {
        const r = p.reservation;
        const [held] = await tx.select({ id: r.id }).from(r).where(and(eq(r.projectId, projectId), eq(r.buyerId, buyer.id),
          sql`${r.phase} <> 'released' AND (${r.codeId}=${codeId} OR (${r.phase} <> 'consumed' AND
            (${referralSnapshot.firstPaidOnly} OR ${r.offer}->>'firstPaidOnly'='true')))`)).limit(1);
        if (held) fail("conflict", "An offer already holds this benefit.");
      }
      const version = await approvedVersion(tx, input);
      event = await insertSale(tx, input, buyer.id, metadata, sourceNamespaceId, version);
    }
    const duplicate = previous !== null;
    const rewards = await postFrozenCommissions(tx, event, referralSnapshot, duplicate);
    if (!duplicate) await finishAdjustments(tx, { productId: projectId, sourceNamespaceId, resourceType: "order", orderId });
    const receipt = minorPurchaseResponseSchema.parse({ success: true, message: "Purchase tracked successfully.",
      productId: projectId, programId: input.programId, orderId, eventId: event.id, codeId,
      customerExternalId: userId, participantId: buyer.id, referralId: event.referralId, referrerParticipantId,
      rewardIds: rewards.map(r => r.id), rewards, duplicate });
    if (!matchesPurchaseAck(input, receipt)) fail("conflict", "Stored receipt differs from accepted terms.");
    if (customer.name !== buyer.name || customer.email !== buyer.email)
      await updateParticipantProfile(tx, projectId, buyer.id, customer);
    return receipt;
  });
}
