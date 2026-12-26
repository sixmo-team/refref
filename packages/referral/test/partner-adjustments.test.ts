import { expect, it } from "vitest";
import {
  adjustmentRequestSchema,
  adjustmentResponseSchema,
  type Adjustment,
} from "../../api-contracts/src/partner/adjustment";
import { adjustmentCandidate } from "../src/partner/adjustments.js";

const input = {
  productId: "shop", programId: "program", customerExternalId: "customer",
  orderId: "invoice:1", resourceType: "invoice", externalOperationId: "seller/bank:refund:1",
  evidenceId: "credit-note:1", kind: "refund", currency: "RUB", amountMinor: "300",
  occurredAt: "2026-03-01T10:00:00Z",
} satisfies Adjustment;

it("retains opaque operation IDs, currency and exact amounts through parsing and calculation", () => {
  for (const currency of ["RUB", "USD", "GBP", "EUR"]) {
    const parsed = adjustmentRequestSchema.parse({ ...input, currency, amountMinor: "9223372036854775807" });
    const fact = { ...parsed, sourceNamespaceId: "api", amountMinor: BigInt(parsed.amountMinor) };
    const result = adjustmentCandidate(fact, {
      ...fact, paidMinor: 9223372036854775807n, policy: "proportional",
      commissions: [{ id: "1", type: "cash", currency: parsed.currency, participantId: "owner",
        status: "approved", disbursedAt: null, originalMinor: 101n }],
    }, []);
    expect(result).toMatchObject({ state: "applied", posting: {
      externalOperationId: "seller/bank:refund:1", remainingPaidMinor: 0n,
      deltas: [{ currency, deltaMinor: -101n }],
    } });
  }
});

it("rejects unsafe or ambiguous money, lost time precision and injected authority", () => {
  for (const amountMinor of [0, 100, "", "0", "-1", "+1", "01", "1.1", "1e2", " 1", "9223372036854775808"])
    expect(adjustmentRequestSchema.safeParse({ ...input, amountMinor }).success).toBe(false);
  for (const invalid of [
    { orderId: " " }, { customerExternalId: "x".repeat(201) }, { evidenceId: "" }, { externalOperationId: "a\0b" },
    { occurredAt: "2026-03-01T10:00:00.0001Z" }, { occurredAt: "2026-03-01T10:00:00+02:00" },
    { currency: "JPY" }, { resourceType: "grant" }, { kind: "void" }, { sourceNamespaceId: "api" },
    { projectId: "elsewhere" }, { participantId: "owner" }, { policy: "proportional" }, { duplicate: true },
  ]) expect(adjustmentRequestSchema.safeParse({ ...input, ...invalid }).success).toBe(false);
});

it("requires exactly one different debit ID for a restoration and none for debits", () => {
  const restoration = { ...input, resourceType: "order", kind: "restoration" };
  for (const invalid of [restoration, { ...restoration, reversesExternalOperationId: input.externalOperationId },
    { ...input, reversesExternalOperationId: "debit" }])
    expect(adjustmentRequestSchema.safeParse(invalid).success).toBe(false);
  expect(adjustmentRequestSchema.parse({ ...restoration, reversesExternalOperationId: "debit" }))
    .toMatchObject({ kind: "restoration", reversesExternalOperationId: "debit" });
});

it("accepts pending and review evidence without presenting either as successful settlement", () => {
  const response = { adjustmentId: "a", orderId: input.orderId, externalOperationId: input.externalOperationId, duplicate: true };
  for (const state of ["pending", "review", "applied"])
    expect(adjustmentResponseSchema.parse({ ...response, state }).state).toBe(state);
  for (const invalid of [{ state: "conflict" }, { state: "paid" }, { state: "applied", success: true }, { state: "review", duplicate: 1 }])
    expect(adjustmentResponseSchema.safeParse({ ...response, ...invalid }).success).toBe(false);
});
