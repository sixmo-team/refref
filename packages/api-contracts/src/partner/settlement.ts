import { minorUnitsSchema, referralInstantSchema } from "@refref/types";
import { z } from "zod";
import { type AppsV1Contract, byId, id, text } from "../apps/v1/common";
import { partnerCurrencySchema as currency } from "./checkout";

const field = (limit: number) => z.string().trim().min(1).max(limit).regex(/^[^\0]+$/);
const idempotencyKey = id.max(200).regex(/^[^\0]+$/);
const amountMinor = minorUnitsSchema.regex(/^[1-9]/);
const recipient = z.strictObject({ name: field(200), details: field(1000) });
const decision = z.enum(["approved", "rejected", "pending_disbursal"]);
const commissionResult = z.strictObject({
  id, status: decision.or(z.literal("disbursed")), disbursedAt: referralInstantSchema.nullable(), payoutManaged: z.boolean(),
});

export const requestPayoutSchema = z.strictObject({ projectId: id, amountMinor, currency, idempotencyKey, recipient });
export const payoutViewSchema = z.strictObject({
  id, projectId: id, participantId: id, currency, amountMinor,
  status: z.enum(["requested", "processing", "completed", "rejected"]),
  createdAt: referralInstantSchema, completedAt: referralInstantSchema.nullable(), assignedTo: id.nullable(),
  // Only the assigned operator's claim response carries destination details.
  recipient: recipient.optional(),
});
export type PayoutView = z.output<typeof payoutViewSchema>;
export const payoutAuditSchema = z.array(z.strictObject({
  actorId: id, status: payoutViewSchema.shape.status, at: text, reason: text.optional(),
}));

export const settlementContracts = {
  "partner.commissionDecision": { request: byId.extend({ status: decision }), response: commissionResult },
  "partner.commissionDisburse": { request: byId, response: commissionResult },
  "partner.payoutClaim": { request: byId, response: payoutViewSchema.extend({
    executionMethod: text.optional(), provider: text.optional(), audit: payoutAuditSchema.optional(),
  }) },
  "partner.payoutComplete": {
    request: byId.extend({ amountMinor, currency, externalReference: field(200), completedAt: referralInstantSchema,
      idempotencyKey, paymentAndNoRefundVerified: z.literal(true) }), response: payoutViewSchema,
  },
  "partner.payoutReject": {
    request: byId.extend({ reason: field(500), transferNotExecutedVerified: z.boolean() }), response: payoutViewSchema,
  },
} satisfies Record<string, AppsV1Contract>;
