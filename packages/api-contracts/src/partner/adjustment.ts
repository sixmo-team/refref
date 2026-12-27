import { minorUnitsSchema, referralIdentifierSchema, referralInstantSchema, resourceTypes } from "@refref/types";
import { z } from "zod";
import { partnerCurrencySchema } from "./checkout";

// Offer and provider IDs are opaque, not frozen's ASCII-only identifiers.
const id = referralIdentifierSchema.max(200).refine((value) => !value.includes("\0"));
const fields = {
  productId: id,
  programId: id,
  customerExternalId: id,
  orderId: id,
  resourceType: z.enum(resourceTypes),
  externalOperationId: id,
  currency: partnerCurrencySchema,
  amountMinor: minorUnitsSchema.regex(/^[1-9]/),
  occurredAt: referralInstantSchema,
  evidenceId: id,
};

export const adjustmentRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...fields, kind: z.enum(["refund", "dispute_loss", "cancellation"]) }),
  z.strictObject({ ...fields, kind: z.literal("restoration"), reversesExternalOperationId: id }),
]).refine((v) => v.kind !== "restoration" || v.reversesExternalOperationId !== v.externalOperationId,
  "Restoration must reference an earlier debit",
);
export type Adjustment = z.infer<typeof adjustmentRequestSchema>;

export const adjustmentResponseSchema = z.strictObject({
  adjustmentId: id,
  orderId: id,
  externalOperationId: id,
  state: z.enum(["applied", "pending", "review"]),
  duplicate: z.boolean(),
});
export type AdjustmentAck = z.infer<typeof adjustmentResponseSchema>;
