import {
  buyerDiscountMinor,
  decimalToMinor,
  MAX_REWARD_MINOR,
  partnerPercentPattern,
  partnerRewardPattern,
  percentOfMinor,
  type BuyerDiscount,
} from "@refref/types";
import { z } from "zod";

// Classic tolerates unrelated extensions, but never let Zod erase a second
// scope or downgrade even a malformed frozen purchase to a major-unit event.
const forbidden = z.never().optional();
const classicOnly = {
  orderAmountMinor: forbidden,
  referralSnapshot: forbidden,
  customer: forbidden,
  customerExternalId: forbidden,
  projectId: forbidden,
  workspaceId: forbidden,
  environment: forbidden,
};
const classicEvent = {
  ...classicOnly,
  timestamp: z.iso.datetime(),
  productId: z.string().min(1),
  programId: z.string().min(1).optional(),
};
const classicUser = {
  ...classicOnly,
  productId: forbidden,
  programId: forbidden,
  userId: z.string().min(1),
};
export const classicSignupSchema = z.object({
  ...classicEvent,
  payload: z.object({
    ...classicUser,
    name: z.string().max(200).optional(),
    email: z.email().max(320).optional(),
    refcode: z.string().min(1).optional(),
  }),
});
export type ClassicSignup = z.infer<typeof classicSignupSchema>;

export const classicPurchaseSchema = z.object({
  ...classicEvent,
  payload: z.object({
    ...classicUser,
    orderAmount: z.number().positive(),
    orderId: z.string().min(1).max(200),
    productIds: z.array(z.string()).optional(),
    currency: z.string().min(1).default("USD"),
  }),
});
export type ClassicPurchase = z.infer<typeof classicPurchaseSchema>;

// Frozen V1 snapshots / V2 purchases predate U's decimal-string money wire.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const scope = { productId: id, programId: id };
const minor = z.int().nonnegative();
const canonicalCode = z.string().regex(/^[a-z0-9]{3,32}$/).refine((code) => code !== "health");
export const inputRefcodeSchema = z.string().max(64).regex(/^\s*[A-Za-z0-9]{3,32}\s*$/).trim().toLowerCase().pipe(canonicalCode);
export const partnerCurrencySchema = z.enum(["USD", "EUR", "GBP", "RUB"]);

export const resolveReferralRequestSchema = z.strictObject({
  ...scope,
  customerExternalId: id,
  code: inputRefcodeSchema,
});
export type ResolveRequest = z.infer<typeof resolveReferralRequestSchema>;

export const buyerDiscountSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({
    kind: z.literal("fixed"),
    amountMinor: minor,
    minPurchaseAmountMinor: minor.nullable(),
  }),
  z.strictObject({
    kind: z.literal("percent"),
    percentDecimal: z.string().regex(partnerPercentPattern),
    minPurchaseAmountMinor: minor.nullable(),
  }),
]) satisfies z.ZodType<BuyerDiscount>;

export const frozenCommissionRuleConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  trigger: z.strictObject({ event: z.literal("purchase") }),
  participantType: z.literal("referrer"),
  conditions: z.strictObject({ firstPaidOnly: z.boolean() }).optional(),
  reward: z.strictObject({
    type: z.literal("cash"),
    amount: z.number().nonnegative(),
    unit: z.enum(["fixed", "percent"]),
    currency: partnerCurrencySchema,
    minPurchaseAmount: z.number().nonnegative().optional(),
    validityDays: z.int().positive().optional(),
  }).refine(({ unit, amount }) =>
    (unit === "fixed" ? partnerRewardPattern : partnerPercentPattern).test(String(amount)),
    "Invalid exact native amount",
  ),
});
export type FrozenCommissionRuleConfig = z.infer<typeof frozenCommissionRuleConfigSchema>;

export const frozenCommissionSchema = z.strictObject({
  basis: z.enum(["base_amount", "payable_amount"]).nullable(),
  rules: z.array(z.strictObject({
    ruleId: id,
    priority: z.int(),
    config: frozenCommissionRuleConfigSchema,
  })).max(32),
}).refine(({ basis, rules }) => (basis === null) === (rules.length === 0),
  "Commission basis is required exactly when cash rules are present",
).refine(({ rules }) => new Set(rules.map((r) => r.ruleId)).size === rules.length,
  "Duplicate commission rule",
);
export type FrozenCommission = z.infer<typeof frozenCommissionSchema>;

const terms = {
  calculationVersion: z.literal(1),
  firstPaidOnly: z.boolean(),
  buyerDiscount: buyerDiscountSpecSchema,
  commission: frozenCommissionSchema,
};
function matchesPolicy(commission: FrozenCommission, currency: string, firstPaidOnly: boolean) {
  return commission.rules.every(({ config }) =>
    config.reward.currency === currency &&
    (config.conditions?.firstPaidOnly ?? false) === firstPaidOnly,
  );
}

export const referralCodeResolutionSchema = z.strictObject({
  ...scope,
  ...terms,
  codeId: id,
  canonicalCode,
  referrerParticipantId: id,
  referrerDisplayName: z.string().max(100).optional(),
  currency: partnerCurrencySchema,
}).refine((v) => matchesPolicy(v.commission, v.currency, v.firstPaidOnly),
  "Frozen rules differ from the resolved currency or first-payment policy",
);
export type ReferralCodeResolution = z.infer<typeof referralCodeResolutionSchema>;

const snapshotFields = z.strictObject({
  ...terms,
  schemaVersion: z.literal(1),
  acceptedAt: z.iso.datetime(),
  offerVersion: z.string().regex(/^[a-f0-9]{64}$/),
  attribution: z.strictObject({
    ...scope,
    codeId: id,
    codeValue: canonicalCode,
    referrerParticipantId: id,
  }),
  pricing: z.strictObject({
    planCode: z.string().min(1).max(100),
    priceVersion: z.string().min(1).max(200),
    currency: partnerCurrencySchema,
    baseAmountMinor: minor,
    discountAmountMinor: minor,
    payableAmountMinor: minor.positive(),
    buyerDiscountApplicable: z.boolean(),
    buyerDiscountReason: z.string().max(200).nullable(),
  }),
});
export type ReferralSnapshotV1 = z.infer<typeof snapshotFields>;

export const referralSnapshotV1Schema = snapshotFields.refine(
  (v) => matchesPolicy(v.commission, v.pricing.currency, v.firstPaidOnly),
  "Frozen rules differ from the accepted currency or first-payment policy",
).refine(({ pricing: p, buyerDiscount }) =>
  p.baseAmountMinor - p.discountAmountMinor === p.payableAmountMinor &&
  buyerDiscountMinor(buyerDiscount, p.baseAmountMinor) === p.discountAmountMinor,
  {
    // Never call exact arithmetic on data that already failed a nested check.
    when: ({ issues }) => issues.length === 0,
    message: "Pricing differs from the accepted discount",
  },
).refine(
  (snapshot) =>
    snapshot.pricing.baseAmountMinor <= MAX_REWARD_MINOR ||
    snapshot.commission.rules.every(({ config }) =>
      frozenCommissionMinor(snapshot, config) <= MAX_REWARD_MINOR,
    ),
  {
    when: ({ issues }) => issues.length === 0,
    message: "Commission exceeds the native reward limit",
  },
);

const order = {
  orderId: id,
  orderAmountMinor: minor.positive(),
  currency: partnerCurrencySchema,
  referralSnapshot: referralSnapshotV1Schema,
};
export const purchaseEventMetadataV2Schema = z.strictObject({
  schemaVersion: z.literal(2),
  source: z.literal("api"),
  ...order,
}).refine(matchesPricing, "Purchase differs from frozen pricing");
export type PurchaseEventMetadataV2 = z.infer<typeof purchaseEventMetadataV2Schema>;

function matchesPricing(value: { orderAmountMinor: number; currency: string; referralSnapshot: ReferralSnapshotV1 }) {
  const { pricing } = value.referralSnapshot;
  return value.orderAmountMinor === pricing.payableAmountMinor && value.currency === pricing.currency;
}

// UTC only. Date.parse would silently discard fractional digits beyond milliseconds.
function acceptedBy(acceptedAt: string, timestamp: string) {
  const accepted = acceptedAt.replace(/\D/g, "");
  const paid = timestamp.replace(/\D/g, "");
  return accepted.padEnd(paid.length, "0") <= paid.padEnd(accepted.length, "0");
}

export const minorPurchaseRequestSchema = z.strictObject({
  ...scope,
  timestamp: z.iso.datetime(),
  payload: z.strictObject({
    ...order,
    userId: id,
    customer: z.strictObject({
      name: z.string().trim().min(1).max(200),
      email: z.email().max(320),
    }),
  }),
}).refine(({ productId, programId, timestamp, payload }) => {
  const { attribution, acceptedAt } = payload.referralSnapshot;
  return attribution.productId === productId && attribution.programId === programId &&
    matchesPricing(payload) && acceptedBy(acceptedAt, timestamp);
}, "Purchase scope, amount or time differs from frozen terms");
export type FrozenPurchase = z.infer<typeof minorPurchaseRequestSchema>;

export const minorPurchaseResponseSchema = z.strictObject({
  ...scope,
  success: z.literal(true),
  message: z.string(),
  eventId: id,
  orderId: id,
  codeId: id,
  customerExternalId: id,
  participantId: id,
  referralId: id,
  referrerParticipantId: id,
  rewardIds: z.array(id).max(32),
  rewards: z.array(z.strictObject({
    id,
    ruleId: id,
    participantId: id,
    type: z.literal("cash"),
    amountMinor: minor.max(MAX_REWARD_MINOR),
    currency: partnerCurrencySchema,
    config: frozenCommissionRuleConfigSchema,
  })).max(32),
  duplicate: z.boolean(),
});
export type PurchaseAck = z.infer<typeof minorPurchaseResponseSchema>;

/** Compute only against the accepted basis, never against a current program. */
export function frozenCommissionMinor(snapshot: ReferralSnapshotV1, config: FrozenCommissionRuleConfig) {
  const { basis } = snapshot.commission;
  if (basis === null) throw new RangeError("Missing commission basis");
  const base = basis === "base_amount" ? snapshot.pricing.baseAmountMinor : snapshot.pricing.payableAmountMinor;
  const { unit, amount } = config.reward;
  return unit === "fixed" ? decimalToMinor(String(amount)) : percentOfMinor(base, String(amount));
}

/** Both operands must have passed the strict wire schemas. Reward order is not material. */
export function matchesPurchaseAck(request: FrozenPurchase, ack: PurchaseAck): boolean {
  const { payload } = request;
  const snapshot = payload.referralSnapshot;
  const { attribution, commission } = snapshot;
  if (
    ack.productId !== request.productId || ack.programId !== request.programId ||
    ack.orderId !== payload.orderId || ack.customerExternalId !== payload.userId ||
    ack.codeId !== attribution.codeId || ack.referrerParticipantId !== attribution.referrerParticipantId ||
    ack.participantId === ack.referrerParticipantId ||
    ack.rewardIds.length !== ack.rewards.length || ack.rewards.length !== commission.rules.length
  ) return false;

  const ids = new Set(ack.rewardIds);
  const rules = new Map(commission.rules.map(({ ruleId, config }) => [ruleId, config]));
  if (ids.size !== ack.rewards.length) return false;
  for (const reward of ack.rewards) {
    const config = rules.get(reward.ruleId);
    if (!config || !ids.delete(reward.id) ||
      reward.participantId !== attribution.referrerParticipantId || reward.currency !== payload.currency ||
      reward.amountMinor !== frozenCommissionMinor(snapshot, config) ||
      reward.config.conditions?.firstPaidOnly !== config.conditions?.firstPaidOnly ||
      reward.config.reward.currency !== config.reward.currency || reward.config.reward.unit !== config.reward.unit ||
      reward.config.reward.amount !== config.reward.amount ||
      reward.config.reward.minPurchaseAmount !== config.reward.minPurchaseAmount ||
      reward.config.reward.validityDays !== config.reward.validityDays
    ) return false;
    rules.delete(reward.ruleId);
  }
  return true;
}
