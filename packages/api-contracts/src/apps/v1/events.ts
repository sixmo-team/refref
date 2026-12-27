import {
  attributionOutcomes,
  attributionReasons,
  eventProcessingReasons,
  evaluationOutcomes,
  processingStates,
  touchKinds,
} from "@refref/types";
import { z } from "zod";
import { purchaseFactsSchema } from "../../v1/intake";
import { aggregateInteger } from "./analytics";
import {
  consoleBigintSchema as bigint,
  byId,
  type ConsoleContract,
  count,
  consoleDateSchema as date,
  eventType,
  id,
  jsonObject,
  nullableText,
  page,
  projectRecord,
  text,
} from "./common";

export const event = z.object({
  ...projectRecord,
  // The participant of the Event, and the individual who acted.
  participantId: text,
  type: eventType,
  actorParticipantId: nullableText,
  sourceEventId: text,
  occurredAt: date,
  receivedAt: date,
  normalizedFacts: jsonObject,
  factsHash: text,
  processingState: z.enum(processingStates),
  processingReason: z.enum(eventProcessingReasons).nullable(),
  attemptCount: count,
  nextAttemptAt: date,
});
const purchase = z.object({
  ...projectRecord,
  eventId: text,
  eventType: z.literal("purchase"),
  participantId: text,
  resourceType: purchaseFactsSchema.shape.resourceType,
  externalResourceId: text,
  subscriptionId: nullableText,
  paidAt: date,
  currency: text,
  currencyExponent: z.int(),
  paidAmountMinor: bigint,
  taxMinor: bigint,
  commissionableAmountMinor: bigint,
});

/**
 * Why an Event got its decision (`diagnoseEvent`): its processing, the
 * attribution decision with the winning touch, and the reward evaluations.
 * It names no participant; the referral names the referrer.
 */
const diagnosis = z.object({
  evidence: z.literal("stored_event_and_accounting"),
  event: z.object({
    id: text,
    type: eventType,
    occurredAt: date,
    receivedAt: date,
    processingState: z.enum(processingStates),
    processingReason: z.enum(eventProcessingReasons).nullable(),
    attemptCount: count,
    nextAttemptAt: date,
  }),
  // Empty while the Event waits for attribution.
  attribution: z.array(
    z.object({
      id: text,
      outcome: z.enum(attributionOutcomes),
      reason: z.enum(attributionReasons),
      method: text,
      programId: nullableText,
      referralId: nullableText,
      evaluatedAt: date,
      // The touch of the referral that the Event uses.
      touch: z
        .object({ id: text, kind: z.enum(touchKinds), occurredAt: date })
        .nullable(),
      // The touches that the decision considered, when it compared touches.
      touchCounts: z
        .object({ candidate: count, eligible: count, selfExcluded: count })
        .nullable(),
    }),
  ),
  evaluations: z.array(
    z.object({
      id: text,
      programId: text,
      ruleId: text,
      termsVersionId: text,
      outcome: z.enum(evaluationOutcomes),
      reason: text,
    }),
  ),
  evaluationsLimit: count,
  limitations: z.array(text),
});

/** The paid total of one currency. */
export const money = z.object({
  currency: text,
  currencyExponent: z.int(),
  amountMinor: aggregateInteger,
});
/**
 * The purchase totals of a participant over all its purchases: its own, and
 * those of the referees of its referrals as the referrer.
 */
const purchaseTotals = z.object({
  participantId: text,
  purchaseCount: count,
  // A positive purchase is conclusive. Zero needs explicit buyer coverage.
  known: z.boolean().optional(),
  paid: z.array(money),
  referralCount: count,
  knownReferralCount: count.optional(),
  paidReferralCount: count,
  referredPurchaseCount: count,
  referredPaid: z.array(money),
});
/** At most 100 participants, as a comma-separated list in the query string. */
const participantIds = z.codec(
  z.string().regex(/^[^,]+(,[^,]+)*$/),
  z.array(id).min(1).max(100),
  {
    decode: (value) => value.split(","),
    encode: (value) => value.join(","),
  },
);

export const eventContracts = {
  // Continue a participant's preview with the last Event ID, not an offset.
  "events.getAll": {
    request: page.extend({
      participantId: id.optional(),
      beforeId: id.optional(),
    }),
    response: z.array(event),
  },
  "events.getById": { request: byId, response: event },
  "events.diagnosis": {
    // Up to 100 evaluations, newest first. Continue from the last evaluation.
    request: z.strictObject({ eventId: id, beforeId: id.optional() }),
    response: diagnosis,
  },
  // A page of 100 Purchases, newest first.
  "events.purchases": {
    request: page.extend({ referralId: id.optional(), beforeId: id.optional() }),
    response: z.array(purchase),
  },
  // One row for each named participant of the Project.
  "events.purchaseTotals": {
    request: z.strictObject({ participantIds }),
    response: z.array(purchaseTotals),
  },
} satisfies Record<string, ConsoleContract>;
