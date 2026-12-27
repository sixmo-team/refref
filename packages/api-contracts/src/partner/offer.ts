import { minorUnitsSchema, referralIdentifierSchema, referralInstantSchema as time } from "@refref/types";
import { z } from "zod";
import { frozenCommissionRuleConfigSchema, frozenCommissionSchema, inputRefcodeSchema } from "./checkout";

const id = referralIdentifierSchema.max(200).refine(value => !value.includes("\0"));
const currency = z.literal("RUB");
const scope = { productId: id, programId: id, customerExternalId: id };
const quote = { ...scope, applyAt: time, periodStart: time, planVersion: id };
const reservation = { ...scope, reservationId: id };
const state = z.enum(["reserved", "bound", "consumed", "released"]);
const basis = { reservationId: id, applicationId: id, duplicate: z.boolean() };

// Only a publication backed by a separately admitted economic version can be quoted.
const offer = z.strictObject({
  validFrom: time.nullable(), validUntil: time.nullable(), eligiblePlans: z.array(id).min(1).nullable(),
  minMinor: minorUnitsSchema.nullable(), combine: z.enum(["allow", "exclude", "unknown"]),
  usage: z.literal("oncePerTenantCode"), firstPaidOnly: z.boolean(),
  accessGrant: z.strictObject({ closedPlanRef: id, benefitTerm: z.string().regex(/^P[1-9]\d{0,3}[DMY]$/) }).nullable(),
  commission: frozenCommissionSchema.nullable(),
});
function validBenefit(t: z.output<typeof offer>, buyerOffer: boolean) {
  if (t.validFrom && t.validUntil && Date.parse(t.validFrom) >= Date.parse(t.validUntil)) return false;
  if (t.accessGrant) return !buyerOffer && t.commission === null && t.minMinor === null;
  if (t.commission === null) return buyerOffer;
  return t.commission.basis === "payable_amount" && t.commission.rules.every(({ config }) =>
    config.reward.currency === "RUB" && config.reward.amount > 0 && config.reward.validityDays === undefined &&
    config.reward.minPurchaseAmount === undefined && (config.conditions?.firstPaidOnly ?? false) === t.firstPaidOnly);
}
const conflict = "Offer conflicts with reviewed benefit or commission";
export const partnerOfferTerms = offer.extend({ meteroidOfferCode: id.nullable() })
  .refine(t => validBenefit(t, t.meteroidOfferCode !== null), conflict);
// The public rules describe the benefit, not the billing redemption code.
export const partnerOfferConsent = offer.extend({ buyerOffer: z.boolean() })
  .refine(t => validBenefit(t, t.buyerOffer), conflict);
export const partnerOfferResolution = partnerOfferTerms.safeExtend({
  codeId: id, canonicalCode: z.string().regex(/^[a-z0-9]{3,32}$/), referrerParticipantId: id, termsId: id,
});
const purchase = z.strictObject({
  eventId: id, referralId: id, participantId: id, referrerParticipantId: id, paidMinor: minorUnitsSchema.regex(/^[1-9]/),
  currency, rewards: z.array(z.strictObject({ id, ruleId: id, participantId: id, type: z.literal("cash"),
    amountMinor: minorUnitsSchema, currency, config: frozenCommissionRuleConfigSchema })),
});
const receipt = { ...basis, orderId: id, codeId: id, termsId: id };
export const partnerOfferContracts = {
  resolve: {
    request: z.strictObject({ ...quote, code: inputRefcodeSchema }), response: partnerOfferResolution,
  },
  reserve: {
    request: z.strictObject({ ...quote, checkoutId: id, codeId: id, termsId: id, consentId: id,
      paidHistory: z.enum(["none", "paid", "unknown"]), historyEvidenceId: id }),
    response: z.strictObject({ reservationId: id, state, termsId: id }),
  },
  bind: {
    request: z.strictObject({ ...reservation, invoiceId: id, periodStart: time, periodEnd: time, currency,
      agreedMinor: minorUnitsSchema }).refine(v => Date.parse(v.periodEnd) > Date.parse(v.periodStart)),
    response: z.strictObject({ reservationId: id, invoiceId: id, state }),
  },
  settle: {
    request: z.strictObject({ ...reservation, orderId: id, kind: z.enum(["paid", "zero"]), currency,
      paidMinor: minorUnitsSchema, confirmedAt: time, evidenceId: id }).refine(v => (v.kind === "zero") === (v.paidMinor === "0")),
    response: z.discriminatedUnion("kind", [z.strictObject({ ...receipt, kind: z.literal("paid"), purchase }),
      z.strictObject({ ...receipt, kind: z.literal("zero"), purchase: z.null() })]),
  },
  grant: {
    request: z.strictObject({ ...reservation, assignmentId: id, closedPlanRef: id, startsAt: time, endsAt: time, evidenceId: id })
      .refine(v => Date.parse(v.endsAt) > Date.parse(v.startsAt)),
    response: z.strictObject({ ...basis, assignmentId: id, kind: z.literal("grant"), purchase: z.null() }),
  },
  release: {
    request: z.strictObject({ ...reservation, closedAt: time, closureEvidenceId: id, unpaid: z.literal(true),
      noLiveLink: z.literal(true), noLiveBenefit: z.literal(true), noPayableInvoice: z.literal(true) }),
    response: z.strictObject({ reservationId: id, state: z.literal("released") }),
  },
} as const;
export type PartnerOfferOperation = keyof typeof partnerOfferContracts;
// Do not promote a frozen resolve-only key when a Program changes mode.
export function partnerOfferAction(op: PartnerOfferOperation) {
  return op === "resolve" ? "offer:resolve" : op === "grant" ? "settle" : op;
}
export type PartnerOfferRequest<T extends PartnerOfferOperation> = z.output<(typeof partnerOfferContracts)[T]["request"]>;
export type PartnerOfferResponse<T extends PartnerOfferOperation> = z.output<(typeof partnerOfferContracts)[T]["response"]>;
