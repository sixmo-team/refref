import { randomUUID } from "node:crypto";
import { adjustmentRequestSchema, adjustmentResponseSchema, partnerCurrencySchema,
  type AdjustmentAck } from "@refref/api-contracts/v1";
import { partnerSchema as p, settlementSchema as s } from "@refref/coredb";
import type { Database } from "@refref/coredb/effect";
import type { PartnerKey } from "@refref/types";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { Effect } from "effect";
import { apiSource, fail, parse, transaction, type ReferralError, type Transaction } from "../service.js";
import { adjustmentCandidate, postingOrder, type AdjustmentEntry, type AdjustmentFact, type AdjustmentPurchase } from "./adjustments.js";
import { lockResource } from "./order.js";
import { partnerKeyMember, partnerPrincipal } from "./scope.js";
import { lockWallet } from "./settlement.js";

const a = s.adjustment;
type Row = typeof a.$inferSelect;
type Target = Pick<AdjustmentFact, "productId" | "sourceNamespaceId" | "resourceType" | "orderId">;

function entry(row: Row): AdjustmentEntry {
  const fact = { productId: row.projectId, programId: row.programId, customerExternalId: row.customerExternalId,
    sourceNamespaceId: row.sourceNamespaceId, resourceType: row.resourceType, orderId: row.orderId,
    externalOperationId: row.externalOperationId, kind: row.kind, amountMinor: row.amountMinor,
    occurredAt: row.occurredAt.toISOString(), currency: row.currency, evidenceId: row.evidenceId,
    ...(row.reversesExternalOperationId !== null ? { reversesExternalOperationId: row.reversesExternalOperationId } : {}) };
  return row.state === "applied" ? { ...fact, state: row.state, applicationSequence: row.applicationSequence! }
    : { ...fact, state: row.state };
}

/** A bank operation cannot choose the source, payment, version or policy.
 * Do not infer the original version from today's program or today's rates. */
async function basis(tx: Transaction, target: Target, programId?: string) {
  const { productId: projectId, sourceNamespaceId, resourceType, orderId } = target;
  const { resourceOwner: o, purchase: b, event: e, referral: r, terms: t, orderEvidence: h } = p;
  const reservation = p.reservation;
  const [owner] = await tx.select({ engine: o.engine, reservationId: o.reservationId, phase: reservation.phase, purchaseId: o.purchaseId,
    programId: sql<string | null>`coalesce(${b.programId},${reservation.programId})` }).from(o)
    .leftJoin(b, and(eq(b.projectId, o.projectId), eq(b.id, o.purchaseId)))
    .leftJoin(reservation, and(eq(reservation.projectId, o.projectId), eq(reservation.sourceNamespaceId, o.sourceNamespaceId),
      eq(o.resourceType, "invoice"), eq(reservation.invoiceId, o.externalResourceId)))
    .where(and(eq(o.projectId, projectId), eq(o.sourceNamespaceId, sourceNamespaceId),
      eq(o.resourceType, resourceType), eq(o.externalResourceId, orderId)));
  if (!owner) return null;
  if (owner.engine !== "partner" || (programId !== undefined && owner.programId !== programId))
    fail("conflict", "Resource is outside this program.");
  // A released invoice remains fenced but can never acquire a paid sale.
  if (owner.reservationId && owner.phase !== "released") return null;
  if (!owner.purchaseId) return { reason: "not_paid" } as const;
  const [root] = await tx.select({ purchase: b, externalId: r.externalId,
    version: sql<number | null>`CASE WHEN ${e.mode}='offer' THEN ${t.version}
      ELSE coalesce((${e.ruleSnapshot}->>'revision')::int,${h.version}) END` })
    .from(b).innerJoin(e, and(eq(e.projectId, b.projectId), eq(e.id, b.eventId)))
    .innerJoin(r, and(eq(r.projectId, e.projectId), eq(r.id, e.referralId)))
    .leftJoin(t, and(eq(t.projectId, b.projectId), eq(t.programId, b.programId), sql`${t.id}=${e.metadata}->>'termsId'`))
    .leftJoin(h, and(eq(h.projectId, b.projectId), eq(h.orderId, b.externalResourceId), eq(h.programId, b.programId),
      sql`${h.snapshot}=${e.metadata}->'referralSnapshot'`))
    .where(and(eq(b.projectId, projectId), eq(b.id, owner.purchaseId), eq(b.sourceNamespaceId, sourceNamespaceId),
      eq(b.resourceType, resourceType), eq(b.externalResourceId, orderId), eq(e.outcome, "processed"), inArray(b.mode, ["frozen", "offer"])));
  const purchase = root?.purchase;
  const currency = partnerCurrencySchema.safeParse(purchase?.currency);
  if (!root?.version || !purchase?.programId || !purchase.paidMinor || !root.externalId || !currency.success)
    return { reason: "unproven_purchase" } as const;
  const rule = s.adjustmentAdmission;
  const [admission] = await tx.select({ policy: rule.policy }).from(rule)
    .where(and(eq(rule.projectId, projectId), eq(rule.programId, purchase.programId), eq(rule.version, root.version)));
  // Project and currency are fixed. Lock distinct beneficiaries in R4 byte
  // order from the original awards, then read decisions in a fresh statement.
  const c = p.commission;
  const participant = sql<string>`${c.participantId} COLLATE "C"`;
  const owners = await tx.selectDistinct({ participantId: participant }).from(c)
    .where(and(eq(c.projectId, projectId), eq(c.eventId, purchase.eventId), eq(c.type, "cash"))).orderBy(participant);
  for (const { participantId } of owners) await lockWallet(tx, { projectId, participantId, currency: currency.data });
  const net = s.commissionNet;
  const lines = await tx.select({ id: net.id, participantId: net.participantId, currency: net.currency,
    originalMinor: net.originalMinor, status: net.status }).from(net)
    .where(and(eq(net.projectId, projectId), eq(net.eventId, purchase.eventId), eq(net.type, "cash")));
  const commissions: AdjustmentPurchase["commissions"][number][] = [];
  for (const line of lines) {
    if (line.currency !== currency.data || line.originalMinor === null || line.originalMinor < 0n ||
      (line.status !== "pending_disbursal" && line.status !== "approved" && line.status !== "rejected" && line.status !== "disbursed"))
      return { reason: "invalid_commission" } as const;
    commissions.push({ id: line.id, currency: currency.data, participantId: line.participantId,
      type: "cash", originalMinor: line.originalMinor });
  }
  const original: AdjustmentPurchase = { ...target, programId: purchase.programId, customerExternalId: root.externalId,
    currency: currency.data, paidMinor: purchase.paidMinor, policy: admission?.policy ?? null, commissions };
  return { purchaseId: purchase.id, version: root.version, original };
}

/** Called under the same resource lock on admission, on first sale and on
 * arrival of a missing debit. Fold by posting order, never bank timestamps. */
export async function finishAdjustments(tx: Transaction, target: Target, incoming?: AdjustmentFact) {
  const { productId: projectId, sourceNamespaceId, resourceType, orderId } = target;
  const resource = and(eq(a.projectId, projectId), eq(a.sourceNamespaceId, sourceNamespaceId),
    eq(a.resourceType, resourceType), eq(a.orderId, orderId));
  if (!incoming && !(await tx.select({ id: a.id }).from(a).where(and(resource, eq(a.state, "pending"))).limit(1)).length) return;
  const rows = await tx.select().from(a).where(resource).orderBy(asc(a.applicationSequence), asc(a.receiptSequence));
  // A different program may bind the invoice while a parked fact is pending.
  // Check ownership on new submissions; retries must match the saved fact
  // both before settlement and after it goes to review.
  const saved = incoming && rows.find(row => row.externalOperationId === incoming.externalOperationId);
  if (incoming && saved && saved.state !== "pending") {
    if (adjustmentCandidate(incoming, null, [entry(saved)]).state === "conflict")
      fail("conflict", "Adjustment retry differs from the original.");
    return { adjustmentId: saved.id, orderId, externalOperationId: saved.externalOperationId, state: saved.state, duplicate: true };
  }
  const journal = rows.map(entry);
  const queue: AdjustmentFact[] = [];
  const ids = new Set<string>();
  for (const fact of journal) {
    if (fact.state !== "pending") continue;
    queue.push(incoming && fact.externalOperationId === incoming.externalOperationId ? incoming : fact);
    if (fact.reversesExternalOperationId) ids.add(fact.reversesExternalOperationId);
  }
  if (incoming && !saved) {
    queue.push(incoming);
    ids.add(incoming.externalOperationId);
    if (incoming.reversesExternalOperationId) ids.add(incoming.reversesExternalOperationId);
  }
  if (ids.size) {
    const other = await tx.select().from(a).where(and(eq(a.projectId, projectId), eq(a.sourceNamespaceId, sourceNamespaceId),
      inArray(a.externalOperationId, [...ids]), or(sql`${a.resourceType}<>${resourceType}`, sql`${a.orderId}<>${orderId}`)));
    journal.push(...other.map(entry));
  }
  const original = await basis(tx, target, saved ? undefined : incoming?.programId);
  const purchase = original?.original ?? null;
  let response: AdjustmentAck | undefined;
  const submit = async (fact: AdjustmentFact) => {
    const key = fact.externalOperationId;
    const prior = rows.find(row => row.externalOperationId === key);
    const result = adjustmentCandidate(fact, purchase, journal);
    if (result.state === "conflict") fail("conflict", "Adjustment retry differs from the original.");
    const id = prior?.id ?? randomUUID();
    const ack = (state: AdjustmentAck["state"]) => ({ adjustmentId: id, orderId, externalOperationId: key, state, duplicate: !!prior });
    const posting = "posting" in result ? result.posting : undefined;
    const review = original?.reason;
    const state: AdjustmentAck["state"] = review ? "review" : result.state;
    const decision = posting && original?.purchaseId ? {
      state: "applied" as const, reason: null, purchaseId: original.purchaseId, version: original.version,
      appliedAt: sql`clock_timestamp()`, applicationSequence: posting.applicationSequence, policy: posting.policy, roundingPolicy: posting.roundingPolicy,
      originalPaidMinor: posting.originalPaidMinor, remainingPaidMinor: posting.remainingPaidMinor,
    } : { state, reason: review ?? ("reason" in result ? result.reason : null),
      purchaseId: purchase?.programId === fact.programId ? original?.purchaseId : null };
    if (!prior) {
      await tx.insert(a).values({ id, projectId, sourceNamespaceId, resourceType, orderId, programId: fact.programId,
        customerExternalId: fact.customerExternalId, externalOperationId: key, evidenceId: fact.evidenceId,
        currency: fact.currency, kind: fact.kind, amountMinor: fact.amountMinor, occurredAt: new Date(fact.occurredAt),
        reversesExternalOperationId: fact.reversesExternalOperationId, ...decision });
    } else if (state !== "pending") {
      await tx.update(a).set(decision).where(and(eq(a.projectId, projectId), eq(a.id, id), eq(a.state, "pending")));
    }
    if (posting?.deltas.length) await tx.insert(s.commissionDelta).values(
      posting.deltas.map(delta => ({ projectId, adjustmentId: id, ...delta })));
    if (prior) journal.splice(journal.findIndex(row => row.externalOperationId === key), 1);
    journal.push(posting ? { ...fact, state: "applied", applicationSequence: posting.applicationSequence }
      : { ...fact, state: state === "pending" ? "pending" : "review" });
    return ack(state);
  };
  for (const fact of postingOrder(queue)) {
    const ack = await submit(fact);
    if (fact === incoming) response = ack;
  }
  return response;
}

export function adjustPartnerPurchase(key: PartnerKey, raw: unknown): Effect.Effect<AdjustmentAck, ReferralError, Database> {
  const { grant, issuedBy } = key;
  const { projectId } = grant;
  return transaction(partnerPrincipal(key), projectId, async tx => {
    if (grant.actions.length !== 1 || grant.actions[0] !== "adjust" || !grant.programId || !await partnerKeyMember(tx, issuedBy, grant))
      fail("forbidden", "Dedicated adjustment grant required.");
    const input = parse(adjustmentRequestSchema, raw);
    if (input.productId !== projectId || input.programId !== grant.programId) fail("forbidden", "Unexpected adjustment scope.");
    const { id: sourceNamespaceId } = await apiSource(tx, projectId);
    await lockResource(tx, projectId, sourceNamespaceId, input.resourceType, input.orderId);
    const fact: AdjustmentFact = { ...input, sourceNamespaceId, amountMinor: BigInt(input.amountMinor) };
    return adjustmentResponseSchema.parse(await finishAdjustments(tx, fact, fact));
  });
}
