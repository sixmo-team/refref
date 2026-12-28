import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  frozenCommissionMinor, purchaseEventMetadataV2Schema, type PurchaseAck, type ReferralSnapshotV1,
} from "@refref/api-contracts/v1";
import { partnerSchema as p } from "@refref/coredb";
import type { Database } from "@refref/coredb/effect";
import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Exit } from "effect";
import { fail, transaction, type Principal, type ReferralError, type Transaction } from "../service.js";
import { utc } from "./program-policy.js";
import { evaluateClassicRules, type ClassicRuleSnapshot } from "./rules.js";

type PartnerEvent = typeof p.event.$inferSelect;
type Posting = {
  ruleId: string;
  participantId: string;
  amountMinor: bigint;
  currency: string;
  type: "cash" | "discount";
  initialStatus: "pending_disbursal" | "approved";
  metadata: unknown;
};

// PostgreSQL requires an unqualified target in FOR UPDATE OF. Only lock the
// event, not the shared definition or nullable side of the referral join.
const lockedEvent = alias(p.event, "locked_event");

// The event, its definition and its original referral are immutable. Never
// resolve a new beneficiary or re-open today's program during processing.
async function lockEvent(tx: Transaction, projectId: string, eventId: string) {
  const e = lockedEvent;
  const [fact] = await tx.select({ event: e, eventType: p.eventDefinition.type,
    name: p.eventDefinition.name, referrerId: p.referral.referrerId }).from(e)
    .innerJoin(p.eventDefinition, eq(p.eventDefinition.id, e.definitionId))
    .leftJoin(p.referral, and(eq(p.referral.projectId, e.projectId), eq(p.referral.id, e.referralId)))
    .where(and(eq(e.projectId, projectId), eq(e.id, eventId))).for("update", { of: e });
  if (!fact) fail("not_found", "Partner event not found.");
  return fact;
}

// A processed replay is a read, not a way to repair a partial or conflicting
// historical batch. Compare the entire set, including unexpected extra rows.
export async function post(tx: Transaction, event: PartnerEvent, expected: Posting[], replay: boolean) {
  const { projectId, programId, id: eventId } = event;
  if (!replay && expected.length) {
    if (!programId) fail("conflict", "Missing commission program.");
    await tx.insert(p.commission).values(expected.map(row => ({
      ...row, id: randomUUID(), projectId, programId, eventId,
    })));
  }
  const rows = await tx.select().from(p.commission).where(and(
    eq(p.commission.projectId, projectId), eq(p.commission.eventId, eventId),
  ));
  // The caller cannot correct a missing historical payout by changing the order.
  if (replay && event.mode === "frozen" && rows.length < expected.length)
    fail("unavailable", "Incomplete frozen commission set.");
  if (rows.length !== expected.length) fail("conflict", "Incomplete commission set.");
  const byRule = new Map(rows.map(row => [row.ruleId, row]));
  for (const spec of expected) {
    const row = byRule.get(spec.ruleId);
    // F stored the *latest* settlement status on the award. On an attested
    // frozen replay it is not part of the purchase ACK and must never be reset.
    const settled = replay && event.mode === "frozen" && row &&
      ["approved", "rejected", "disbursed"].includes(row.initialStatus);
    if (!row || row.programId !== programId || row.participantId !== spec.participantId ||
      row.amountMinor !== spec.amountMinor || row.currency !== spec.currency || row.type !== spec.type ||
      (!settled && row.initialStatus !== spec.initialStatus) || !isDeepStrictEqual(row.metadata, spec.metadata))
      fail("conflict", "Commission differs from accepted facts.");
  }
  return byRule;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Bind the stored envelope to the locked event. evaluateClassicRules checks
// the revision, decision identities, rule configs and award metadata.
function requireClassicSnapshot(snapshot: unknown, event: PartnerEvent, eventType: string, referrerId: string | null):
  asserts snapshot is ClassicRuleSnapshot {
  const metadata = event.metadata;
  const orderAmount = metadata && typeof metadata === "object" && "orderAmount" in metadata ? metadata.orderAmount : null;
  if (event.mode !== "classic" || event.outcome === "unknown" || !record(snapshot) || snapshot.schemaVersion !== 1 ||
    !Array.isArray(snapshot.rules) || snapshot.orderAmount !== orderAmount ||
    snapshot.projectId !== event.projectId || snapshot.programId !== event.programId ||
    snapshot.definitionId !== event.definitionId || snapshot.eventType !== eventType ||
    snapshot.transport !== event.transport || snapshot.participantId !== event.participantId ||
    snapshot.referrerId !== referrerId || (metadata !== null && (typeof metadata !== "object" ||
      !("schemaVersion" in metadata) || metadata.schemaVersion !== 1)))
    fail("conflict", "Unproven classic event snapshot.");
}

function classicPostings(event: PartnerEvent, eventType: string, referrerId: string | null) {
  const snapshot = event.ruleSnapshot;
  requireClassicSnapshot(snapshot, event, eventType, referrerId);
  const rows = evaluateClassicRules(snapshot);
  for (const rule of snapshot.rules) {
    if (typeof rule.ruleId !== "string" ||
      (rule.skipReason === "inactive" || rule.skipReason === "event_mismatch"
        ? "config" in rule || "participantId" in rule || "metadata" in rule
        : rule.origin !== "custom" && rule.origin !== "template"))
      fail("conflict", "Unproven classic reward decision.");
    if (rule.skipReason !== null) continue;
    const { couponCode, validUntil, minPurchaseAmount } = rule.metadata;
    if (event.transport === "web" && rule.config.reward.type === "discount") {
      if (!event.occurredAt || typeof couponCode !== "string" || !/^REF-[A-Z0-9]{6}$/.test(couponCode) ||
        validUntil !== new Date(event.occurredAt.getTime() + 30 * 86_400_000).toISOString() ||
        minPurchaseAmount !== (rule.config.reward.unit === "percent" ? 50 : undefined))
        fail("conflict", "Unproven classic coupon.");
    } else if (couponCode !== undefined || validUntil !== undefined || minPurchaseAmount !== undefined)
      fail("conflict", "Unexpected classic coupon.");
  }
  return rows;
}

// F recorded a ledger, not executable rule revisions. Compare the immutable
// award, never the later decisions or net balance, at import and on replay.
const c = p.commission;
export const retainedCredit = {
  id: c.id, ruleId: c.ruleId, participantId: c.participantId, type: c.type,
  initial: {
    amountMinor: sql<string | null>`${c.amountMinor}::text`, currency: c.currency, status: c.initialStatus, metadata: c.metadata,
    disbursedAt: utc(c.disbursedAt),
  },
};

async function replayHistoricalPurchase(tx: Transaction, event: PartnerEvent, proof: object & { purchase: unknown }) {
  const { id: eventId, projectId, programId, transport, profile, definitionId, participantId: buyerId, referralId, codeId, metadata } = event;
  if (!("revision" in proof) || proof.revision !== null || "schemaVersion" in proof ||
    !("rules" in proof) || !Array.isArray(proof.rules) ||
    !isDeepStrictEqual(proof.purchase, { eventId, projectId, programId, transport, profile, definitionId, buyerId, referralId, codeId, metadata }))
    fail("conflict", "Unproven historical purchase.");
  const rows = await tx.select(retainedCredit).from(c).where(and(eq(c.projectId, projectId), eq(c.eventId, eventId)));
  if (rows.length !== proof.rules.length) fail("conflict", "Incomplete historical commission set.");
  const byId = new Map(rows.map(row => [row.id, row]));
  const credits: unknown[] = proof.rules;
  for (const credit of credits) {
    if (!record(credit) || typeof credit.id !== "string" || !isDeepStrictEqual(credit, byId.get(credit.id)))
      fail("conflict", "Historical commission differs from accepted facts.");
    byId.delete(credit.id);
  }
}

/** Intake has already committed. A failed worker cannot overwrite a racing
 * success, and neither path changes the operator's separately audited status. */
export function finishClassic(principal: Principal, projectId: string, eventId: string):
  Effect.Effect<void, ReferralError, Database> {
  const target = and(eq(p.event.projectId, projectId), eq(p.event.id, eventId), eq(p.event.mode, "classic"));
  return transaction(principal, projectId, async tx => {
    const { event, eventType, referrerId } = await lockEvent(tx, projectId, eventId);
    const replay = event.outcome === "processed";
    const proof = event.ruleSnapshot;
    if (replay && event.mode === "classic" && eventType === "purchase" && proof && typeof proof === "object" && "purchase" in proof)
      return replayHistoricalPurchase(tx, event, proof);
    await post(tx, event, classicPostings(event, eventType, referrerId), replay);
    if (!replay) await tx.update(p.event).set({ outcome: "processed", updatedAt: sql`now()` }).where(target);
  }).pipe(Effect.onExit(exit => Exit.isSuccess(exit) ? Effect.void : transaction(principal, projectId, async tx => {
    await tx.update(p.event).set({ outcome: "failed", updatedAt: sql`now()` })
      .where(and(target, eq(p.event.outcome, "pending")));
  }).pipe(Effect.orDie)));
}

/** The order transaction proves the accepted edition. Bind its request to the
 * stored V2 event and return real commission IDs in that snapshot's order. */
export async function postFrozenCommissions(
  tx: Transaction, input: PartnerEvent, snapshot: ReferralSnapshotV1, replay: boolean,
): Promise<PurchaseAck["rewards"]> {
  const { event, eventType, name, referrerId } = await lockEvent(tx, input.projectId, input.id);
  const parsed = purchaseEventMetadataV2Schema.safeParse(event.metadata);
  if (event.mode !== "frozen" || event.outcome !== "processed" || eventType !== "purchase" ||
    !isDeepStrictEqual(input, event) || !parsed.success || event.businessKey !== parsed.data.orderId ||
    !isDeepStrictEqual(snapshot, parsed.data.referralSnapshot))
    fail("conflict", "Unproven frozen purchase.");
  const accepted = parsed.data.referralSnapshot;
  const { attribution, commission, pricing } = accepted;
  const proof = event.ruleSnapshot;
  if (!proof || typeof proof !== "object" || !("rules" in proof) || !isDeepStrictEqual(proof.rules, commission.rules))
    fail("conflict", "Frozen commission proof differs.");
  if (attribution.productId !== event.projectId || attribution.programId !== event.programId ||
    attribution.codeId !== event.codeId || attribution.referrerParticipantId !== referrerId ||
    event.participantId === referrerId) fail("conflict", "Frozen purchase attribution differs.");
  const metadata = { schemaVersion: 1, notes: `Generated from ${name} event` };
  const expected = commission.rules.map(({ ruleId, config }) => ({
    ruleId, participantId: referrerId, amountMinor: BigInt(frozenCommissionMinor(accepted, config)),
    type: "cash" as const, initialStatus: "pending_disbursal" as const, currency: pricing.currency, metadata,
  }));
  const byRule = await post(tx, event, expected, replay);
  return commission.rules.map(({ ruleId, config }) => {
    const row = byRule.get(ruleId)!;
    return { id: row.id, ruleId, participantId: row.participantId, type: "cash", amountMinor: Number(row.amountMinor),
      currency: pricing.currency, config };
  });
}
