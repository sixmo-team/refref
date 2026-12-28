import { z } from "zod";
import { aggregateInteger as minor } from "../apps/v1/analytics";
import { type AppsV1Contract, consoleDateSchema as date, count, id, nullableText, text } from "../apps/v1/common";
import { partnerCurrencySchema as currency } from "./checkout";
import { payoutAuditSchema, payoutViewSchema, requestPayoutSchema } from "./settlement";

const balance = z.strictObject({
  currency, eligibleMinor: minor, reservedMinor: minor, completedMinor: minor, availableMinor: minor,
  reviewHold: z.boolean(), setoffHold: z.boolean(),
  programs: z.array(z.strictObject({ programId: id, eligibleMinor: minor, adjustedMinor: minor })),
});
const category = z.strictObject({
  currency: nullableText, type: text, status: z.enum(["pending_disbursal", "approved", "rejected", "disbursed"]),
  originalMinor: minor.nullable(), adjustedMinor: minor, netMinor: minor.nullable(),
});
const commission = category.extend({
  id, programId: id, programName: text, ruleId: id.nullable(), eventId: id.nullable(), createdAt: date, disbursedAt: date.nullable(),
});
const cursor = z.string().regex(/^[A-Za-z0-9_-]+$/).max(8192);
const filters = z.strictObject({ currency: currency.optional(), cursor: cursor.optional() });
const payoutFilters = filters.extend({ status: payoutViewSchema.shape.status.optional() });
// A list, even for the assignee, cannot carry the claim's bank details.
const listed = payoutViewSchema.omit({ recipient: true });
const history = listed.extend({
  executionMethod: text.optional(), provider: text.optional(), externalReference: text.optional(),
});
const page = z.strictObject({ items: z.array(history), nextCursor: cursor.nullable() });

export const payoutViewContracts = {
  "partner.payouts": { request: payoutFilters.extend({ participantId: id.optional() }),
    response: page.extend({ items: z.array(history.extend({ audit: payoutAuditSchema.optional() })) }) },
} satisfies Record<string, AppsV1Contract>;

export const ownerPayoutContracts = {
  wallet: {
    request: z.strictObject({ projectId: id, editRecipient: z.literal("true").optional() }),
    response: z.strictObject({
      balances: z.array(balance), categories: z.array(category.extend({ count })),
      recipient: requestPayoutSchema.shape.recipient.nullable().optional(),
    }),
  },
  commissions: {
    request: filters.extend({ projectId: id, status: category.shape.status.optional(), programId: id.optional() }),
    response: page.extend({ items: z.array(commission) }),
  },
  payouts: { request: payoutFilters.extend({ projectId: id }), response: page },
  requestPayout: { request: requestPayoutSchema, response: listed },
} satisfies Record<string, AppsV1Contract>;
