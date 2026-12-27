import type { PurchaseAck } from "@refref/api-contracts/v1";
import { halfUp, type adjustmentKinds, type resourceTypes } from "@refref/types";

type Currency = PurchaseAck["rewards"][number]["currency"];
// productId is the verified project ID. The server supplies sourceNamespaceId.
type Resource = Pick<PurchaseAck, "productId" | "programId" | "customerExternalId" | "orderId"> & {
  sourceNamespaceId: string;
  resourceType: (typeof resourceTypes)[number];
  currency: Currency;
};
export type AdjustmentFact = Resource & {
  externalOperationId: string;
  kind: (typeof adjustmentKinds)[number];
  amountMinor: bigint;
  occurredAt: string;
  evidenceId: string;
  reversesExternalOperationId?: string;
};
export type AdjustmentEntry = AdjustmentFact & (
  | { state: "pending" | "review" }
  | { state: "applied"; applicationSequence: number }
);

type Commission = {
  participantId: string;
  currency: Currency;
  type: "cash" | "discount";
  status: "pending_disbursal" | "approved" | "rejected" | "disbursed";
  disbursedAt: Date | null;
};
export type AdjustmentPurchase = Resource & {
  paidMinor: bigint;
  // Only an agreement covering all cash rules (including fixed) qualifies.
  policy: "proportional" | null;
  commissions: readonly (Commission & { id: string; originalMinor: bigint })[];
};

function eligible(row: Commission) {
  return row.type === "cash" && row.status === "approved" && row.disbursedAt === null;
}

/** Payout totals are independently aggregated for this exact account, never per rule. */
export function cashBalance(
  account: Pick<Commission, "participantId" | "currency"> & {
    productId: string; reservedMinor: bigint; completedMinor: bigint;
  },
  earnings: readonly (Commission & { productId: string; netMinor: bigint })[],
) {
  const { productId, participantId, currency, reservedMinor, completedMinor } = account;
  let eligibleMinor = 0n;
  for (const row of earnings) {
    if (row.productId === productId && row.participantId === participantId && row.currency === currency && eligible(row))
      eligibleMinor += row.netMinor;
  }
  return { eligibleMinor, reservedMinor, completedMinor, availableMinor: eligibleMinor - reservedMinor - completedMinor };
}

function sameSource(a: Resource, b: Resource) {
  return a.productId === b.productId && a.sourceNamespaceId === b.sourceNamespaceId;
}
function sameResource(a: Resource, b: Resource) {
  return sameSource(a, b) && a.resourceType === b.resourceType && a.orderId === b.orderId;
}
function sameScope(a: Resource, b: Resource) {
  return sameResource(a, b) && a.customerExternalId === b.customerExternalId &&
    a.programId === b.programId && a.currency === b.currency;
}

// Keep receipt order except for a restoration received before its own debit.
// Once the debit arrives, release its queued credits before the next charge.
export function* postingOrder(facts: readonly AdjustmentFact[]) {
  const debits = new Set(facts.filter(f => f.kind !== "restoration").map(f => f.externalOperationId));
  const waiting = new Map<string, AdjustmentFact[]>();
  for (const fact of facts) {
    const parent = fact.reversesExternalOperationId;
    if (fact.kind === "restoration" && parent && debits.has(parent)) {
      const queue = waiting.get(parent);
      if (queue) queue.push(fact);
      else waiting.set(parent, [fact]);
      continue;
    }
    yield fact;
    if (debits.delete(fact.externalOperationId)) {
      const credits = waiting.get(fact.externalOperationId);
      if (credits) yield* credits;
    }
  }
}

/**
 * Requires the complete applied sequence for this resource plus any matching
 * operation and reversal keys across the source. Only `posting` proposes new
 * deltas: a pending fact can become applicable, but a terminal retry cannot.
 */
export function adjustmentCandidate(
  fact: AdjustmentFact,
  purchase: AdjustmentPurchase | null,
  journal: readonly AdjustmentEntry[],
) {
  const reversal = fact.reversesExternalOperationId;
  let prior: AdjustmentEntry | undefined;
  let debit: AdjustmentEntry | undefined;
  let ambiguousDebit = false;
  for (const row of journal) {
    if (!sameSource(row, fact)) continue;
    if (row.externalOperationId === reversal) {
      if (debit) ambiguousDebit = true;
      debit = row;
    }
    if (row.externalOperationId !== fact.externalOperationId) continue;
    if (prior) return { state: "review", reason: "invalid_history", duplicate: true } as const;
    prior = row;
  }
  if (prior) {
    if (!sameScope(prior, fact) || prior.kind !== fact.kind || prior.amountMinor !== fact.amountMinor ||
      prior.evidenceId !== fact.evidenceId || prior.reversesExternalOperationId !== reversal ||
      Date.parse(prior.occurredAt) !== Date.parse(fact.occurredAt)) return { state: "conflict" } as const;
    if (prior.state !== "pending") return { state: prior.state, duplicate: true } as const;
  }
  const duplicate = prior !== undefined;
  const review = (reason: string) => ({ state: "review", reason, duplicate }) as const;
  if (fact.amountMinor <= 0n) return review("invalid_amount");
  const restoring = fact.kind === "restoration";
  if (restoring) {
    if (ambiguousDebit) return review("invalid_history");
    if (!reversal || reversal === fact.externalOperationId ||
      (debit && (!sameScope(debit, fact) || debit.kind === "restoration" || debit.state === "review")))
      return review("invalid_reversal");
  } else if (reversal !== undefined) return review("invalid_reversal");
  if (!purchase) return { state: "pending", reason: "purchase_missing", duplicate } as const;
  if (!sameScope(fact, purchase)) return review("purchase_mismatch");
  if (purchase.paidMinor <= 0n) return review("not_paid");
  if (purchase.policy !== "proportional") return review("policy_unconfirmed");

  // null marks restorations: they can never themselves be reversed.
  const unrestored = new Map<string, bigint | null>();
  let remaining = purchase.paidMinor;
  let sequence = 0;
  for (const row of journal) {
    if (row.state !== "applied" || !sameResource(row, fact)) continue;
    if (row.applicationSequence !== ++sequence || !sameScope(row, fact) ||
      row.amountMinor <= 0n || unrestored.has(row.externalOperationId)) return review("invalid_history");
    if (row.kind === "restoration") {
      const id = row.reversesExternalOperationId;
      if (!id) return review("invalid_history");
      const left = unrestored.get(id);
      if (!left || row.amountMinor > left) return review("invalid_history");
      unrestored.set(id, left - row.amountMinor);
      unrestored.set(row.externalOperationId, null);
      remaining += row.amountMinor;
    } else {
      if (row.reversesExternalOperationId !== undefined || row.amountMinor > remaining) return review("invalid_history");
      unrestored.set(row.externalOperationId, row.amountMinor);
      remaining -= row.amountMinor;
    }
  }

  if (restoring) {
    if (!debit || debit.state === "pending") return { state: "pending", reason: "debit_missing", duplicate } as const;
    if (fact.amountMinor > (unrestored.get(debit.externalOperationId) ?? 0n)) return review("exceeds_debit");
  }
  const remainingPaidMinor = remaining + (restoring ? fact.amountMinor : -fact.amountMinor);
  if (remainingPaidMinor < 0n || remainingPaidMinor > purchase.paidMinor) return review("exceeds_paid");

  const deltas = [];
  const ids = new Set<string>();
  for (const row of purchase.commissions) {
    if (row.type !== "cash" || row.originalMinor <= 0n) continue;
    if (row.currency !== purchase.currency || ids.has(row.id)) return review("invalid_commission");
    ids.add(row.id);
    const previousTargetMinor = halfUp(row.originalMinor * remaining, purchase.paidMinor);
    const targetMinor = halfUp(row.originalMinor * remainingPaidMinor, purchase.paidMinor);
    const deltaMinor = targetMinor - previousTargetMinor;
    deltas.push({
      commissionId: row.id, participantId: row.participantId, currency: row.currency,
      originalMinor: row.originalMinor, previousTargetMinor, targetMinor, deltaMinor,
      eligibleDeltaMinor: eligible(row) ? deltaMinor : 0n,
    });
  }
  return {
    state: "applied", duplicate,
    posting: {
      externalOperationId: fact.externalOperationId, applicationSequence: sequence + 1,
      policy: purchase.policy, roundingPolicy: "half_up",
      originalPaidMinor: purchase.paidMinor, remainingPaidMinor, deltas,
    },
  } as const;
}
