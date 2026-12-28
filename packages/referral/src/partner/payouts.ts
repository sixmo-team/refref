import { randomUUID } from "node:crypto";
import { requestPayoutSchema, settlementContracts, type PayoutView } from "@refref/api-contracts/apps/v1";
import { hasPostgresCode, settlementSchema as s } from "@refref/coredb";
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { lockParty } from "../participants.js";
import { serverNow } from "../programs.js";
import { fail, operation, parse, type Principal, type Transaction } from "../service.js";
import { project } from "./admission.js";
import { requireOwner } from "./membership.js";
import { payoutAudit } from "./payout-views.js";
import { lockWallet, settlementAdmin, walletStatement, type WalletKey } from "./settlement.js";

const payout = s.payout;
type Payout = typeof payout.$inferSelect;
const claim = settlementContracts["partner.payoutClaim"].request.extend(project);
const complete = settlementContracts["partner.payoutComplete"].request.extend(project);
const reject = settlementContracts["partner.payoutReject"].request.extend(project);
type Request = z.output<typeof requestPayoutSchema>;
type Claim = z.output<typeof claim>;
type Complete = z.output<typeof complete>;
type Reject = z.output<typeof reject>;

// Neither ownership nor workspace membership alone grants bank-detail access
// here. The owner edits the current recipient via a separate scoped read.
export function payoutView(row: Payout, operatorId?: string): PayoutView {
  const { id, projectId, participantId, amountMinor, currency, status, assignedTo, createdAt, completedAt } = row;
  const view: PayoutView = { id, projectId, participantId, amountMinor: amountMinor.toString(), currency, status,
    assignedTo: operatorId ? assignedTo : null, createdAt: createdAt.toISOString(), completedAt: completedAt?.toISOString() ?? null };
  if (status === "processing" && operatorId && operatorId === assignedTo)
    view.recipient = { name: row.recipient.name, details: row.recipient.details };
  return view;
}

async function requireCoverage(tx: Transaction, { projectId, participantId, currency }: WalletKey, amount: bigint) {
  const balance = await walletStatement(tx, projectId, participantId, currency);
  if (balance.reviewHold || balance.setoffHold) fail("conflict", "Payout requires adjustment review.");
  if (balance.availableMinor < amount) fail("conflict", "Insufficient available earnings.");
}

export async function requestWithdrawal(tx: Transaction, userId: string, input: Request) {
  const { projectId, currency, idempotencyKey, recipient } = input;
  const participantId = await requireOwner(tx, userId, projectId, "not_found");
  await lockParty(tx, projectId, participantId, "share");
  const account = { projectId, participantId, currency };
  // Currency is deliberately absent: the same retry key cannot reserve RUB
  // and USD in parallel. Compare the immutable request before reading funds.
  const key = JSON.stringify(["partner.payout.request", projectId, participantId, idempotencyKey]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
  await lockWallet(tx, account);
  if (await requireOwner(tx, userId, projectId, "not_found") !== participantId) fail("forbidden", "Ownership changed.");
  const [prior] = await tx.select().from(payout).where(and(eq(payout.projectId, projectId), eq(payout.participantId, participantId),
    eq(payout.idempotencyKey, idempotencyKey)));
  const amountMinor = BigInt(input.amountMinor);
  if (prior) {
    if (prior.amountMinor !== amountMinor || prior.currency !== currency || prior.requestedBy !== userId ||
      prior.recipient.name !== recipient.name || prior.recipient.details !== recipient.details)
      fail("conflict", "Payout request key identifies different facts.");
    return payoutView(prior);
  }
  await requireCoverage(tx, account, amountMinor);
  const providedAt = (await serverNow(tx)).toISOString();
  // The INSERT trigger also records the current recipient and initial audit.
  const [row] = await tx.insert(payout).values({ ...account, id: randomUUID(), idempotencyKey, requestedBy: userId,
    amountMinor, recipient: { ...recipient, providedBy: userId, providedAt } }).returning();
  if (!row) throw new Error("Missing payout request.");
  return payoutView(row);
}

async function lockedPayout(tx: Transaction, actor: Principal, { projectId, id }: Claim) {
  await settlementAdmin(tx, actor, projectId);
  const scope = and(eq(payout.projectId, projectId), eq(payout.id, id));
  const [key] = await tx.select({ projectId: payout.projectId, participantId: payout.participantId, currency: payout.currency })
    .from(payout).where(scope);
  if (!key) fail("not_found", "Payout not found.");
  await lockParty(tx, projectId, key.participantId, "share");
  await lockWallet(tx, key);
  const [row] = await tx.select().from(payout).where(scope).for("update");
  if (!row) fail("not_found", "Payout not found.");
  return row;
}

async function transition(tx: Transaction, row: Payout, values: Partial<typeof payout.$inferInsert>, operatorId?: string) {
  const [changed] = await tx.update(payout).set(values).where(and(eq(payout.projectId, row.projectId), eq(payout.id, row.id),
    eq(payout.status, row.status))).returning();
  if (!changed) fail("conflict", "Payout changed.");
  return payoutView(changed, operatorId);
}

async function assign(tx: Transaction, actor: Principal, input: Claim) {
  const row = await lockedPayout(tx, actor, input);
  const executionNamespace = process.env.PAYOUT_MANUAL_EXECUTION_NAMESPACE?.trim();
  if (!executionNamespace) fail("unavailable", "Manual payout account not configured.");
  if (row.status === "processing" && row.assignedTo === actor.id && row.executionNamespace === executionNamespace)
    return payoutView(row, actor.id);
  if (row.status !== "requested") fail("conflict", "Payout unavailable for assignment.");
  // This request is already in reservedMinor. A proved refund can leave it
  // uncovered, but a second deduction of the request would be incorrect.
  await requireCoverage(tx, row, 0n);
  return transition(tx, row, { status: "processing", assignedTo: actor.id,
    executionMethod: "manual", provider: "manual", executionNamespace }, actor.id);
}

async function confirm(tx: Transaction, actor: Principal, input: Complete) {
  const row = await lockedPayout(tx, actor, input);
  const completedAt = new Date(input.completedAt);
  if (row.amountMinor !== BigInt(input.amountMinor) || row.currency !== input.currency || row.assignedTo !== actor.id)
    fail("conflict", "Payment does not match the assigned payout.");
  if (completedAt < row.createdAt || completedAt > await serverNow(tx)) fail("invalid", "Invalid transfer time.");
  if (row.status === "completed" && row.confirmedBy === actor.id && row.confirmationKey === input.idempotencyKey &&
      row.externalReference === input.externalReference && row.completedAt?.getTime() === completedAt.getTime()) return payoutView(row);
  if (row.status !== "processing") fail("conflict", "Transfer must match the original claim.");
  // Confirm what happened under the original namespace even after rotation,
  // a refund or a restart. The partial UNIQUE index arbitrates other wallets.
  try {
    return await transition(tx, row, { status: "completed", completedAt, confirmedBy: actor.id,
      confirmationKey: input.idempotencyKey, externalReference: input.externalReference,
      paymentAndNoRefundVerified: input.paymentAndNoRefundVerified });
  } catch (error) {
    if (hasPostgresCode(error, ["23505"], "payout_execution")) fail("conflict", "Transfer reference already recorded.");
    throw error;
  }
}

async function release(tx: Transaction, actor: Principal, input: Reject) {
  const row = await lockedPayout(tx, actor, input);
  const { reason, transferNotExecutedVerified } = input;
  if (row.status === "rejected" && row.rejectedBy === actor.id && row.reason === reason &&
      row.transferNotExecutedVerified === transferNotExecutedVerified) return payoutView(row);
  if (row.status !== "requested" && !(row.status === "processing" && row.assignedTo === actor.id && transferNotExecutedVerified))
    fail("conflict", "Cannot release an unknown or terminal transfer.");
  return transition(tx, row, { status: "rejected", rejectedBy: actor.id, reason, transferNotExecutedVerified });
}

export function requestPayout(tx: Transaction, userId: string, input: Request) {
  return requestWithdrawal(tx, userId, parse(requestPayoutSchema, input));
}
export function claimPayout(tx: Transaction, actor: Principal, input: Claim) {
  return assign(tx, actor, parse(claim, input));
}
export function completePayout(tx: Transaction, actor: Principal, input: Complete) {
  return confirm(tx, actor, parse(complete, input));
}
export function rejectPayout(tx: Transaction, actor: Principal, input: Reject) {
  return release(tx, actor, parse(reject, input));
}

export function claimPartnerPayout(actor: Principal, input: unknown) {
  return operation(claim, actor, input, async (tx, body) => {
    const view = await assign(tx, actor, body);
    const [details] = await tx.select({ audit: payoutAudit, executionMethod: payout.executionMethod, provider: payout.provider })
      .from(payout).where(and(eq(payout.projectId, body.projectId), eq(payout.id, body.id)));
    if (!details?.audit || !details.executionMethod || !details.provider) fail("conflict", "Missing payout assignment.");
    return { ...view, audit: details.audit, executionMethod: details.executionMethod, provider: details.provider };
  });
}
export function completePartnerPayout(actor: Principal, input: unknown) {
  return operation(complete, actor, input, (tx, body) => confirm(tx, actor, body));
}
export function rejectPartnerPayout(actor: Principal, input: unknown) {
  return operation(reject, actor, input, (tx, body) => release(tx, actor, body));
}
