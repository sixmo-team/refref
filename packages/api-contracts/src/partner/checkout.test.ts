import { describe, expect, it } from "vitest";
import { programOfferSchema } from "../v1/program-offer";
import { adjustmentRequestSchema } from "./adjustment";
import { partnerOfferContracts } from "./offer";
import {
  classicPurchaseSchema,
  classicSignupSchema,
  matchesPurchaseAck,
  minorPurchaseRequestSchema,
  minorPurchaseResponseSchema,
  purchaseEventMetadataV2Schema,
  referralCodeResolutionSchema,
  referralSnapshotV1Schema,
  resolveReferralRequestSchema,
  type FrozenPurchase,
  type PurchaseAck,
} from "./checkout";

const scope = { productId: "shop_1", programId: "program-1" };
const timestamp = "2026-01-03T00:00:00Z";
const config = {
  schemaVersion: 1,
  participantType: "referrer",
  trigger: { event: "purchase" },
  conditions: { firstPaidOnly: true },
  reward: { type: "cash", unit: "percent", amount: 50, currency: "RUB" },
} as const;
const rule = { ruleId: "cash", priority: 1, config };
const resolution = {
  ...scope,
  codeId: "code",
  canonicalCode: "abc123",
  referrerParticipantId: "owner",
  currency: "RUB",
  calculationVersion: 1,
  firstPaidOnly: true,
  buyerDiscount: { kind: "percent", percentDecimal: "50", minPurchaseAmountMinor: null },
  commission: { basis: "payable_amount", rules: [rule] },
} as const;
const pricing = {
  currency: "RUB",
  planCode: "plan",
  priceVersion: "v1",
  baseAmountMinor: 101,
  discountAmountMinor: 51,
  payableAmountMinor: 50,
  buyerDiscountApplicable: true,
  buyerDiscountReason: null,
} as const;
const snapshot = {
  schemaVersion: 1,
  calculationVersion: 1,
  acceptedAt: timestamp,
  offerVersion: "a".repeat(64),
  attribution: { ...scope, codeId: "code", codeValue: "abc123", referrerParticipantId: "owner" },
  firstPaidOnly: true,
  pricing,
  buyerDiscount: resolution.buyerDiscount,
  commission: { basis: "payable_amount", rules: [rule] },
} satisfies FrozenPurchase["payload"]["referralSnapshot"];
const payload = {
  userId: "buyer",
  orderId: "order",
  orderAmountMinor: 50,
  currency: "RUB",
  customer: { name: "Иван", email: "customer@example.test" },
  referralSnapshot: snapshot,
} satisfies FrozenPurchase["payload"];
const purchase = { ...scope, timestamp, payload };

describe("classicWireIsNotV2", () => {
  const userId = " клиент-東京 ";
  const major = { userId, orderId: "я".repeat(200), orderAmount: 0.025, productIds: ["商品"] };
  const classic = { timestamp, productId: "Магазин", payload: major };

  it("retains Unicode, subcent major, items, optional program and unknown currencies", () => {
    expect(classicPurchaseSchema.parse({ ...classic, extension: true })).toEqual({
      ...classic, payload: { ...major, currency: "USD" },
    });
    const explicit = { ...classic, programId: "Лето", payload: { ...major, currency: "credits" } };
    expect(classicPurchaseSchema.parse(explicit)).toEqual(explicit);
    const signup = { ...classic, payload: { userId, name: "Иван", refcode: "ABC123" } };
    expect(classicSignupSchema.parse(signup)).toEqual(signup);
    expect(classicSignupSchema.parse({ ...signup, programId: "Лето" }).programId).toBe("Лето");
  });

  it("does not strip a mixed or invalid V2 into a valid V1", () => {
    for (const extra of [{ orderAmountMinor: 1 }, { orderAmountMinor: null }, { referralSnapshot: {} }, { customer: payload.customer }]) {
      expect(classicPurchaseSchema.safeParse({ ...classic, payload: { ...major, ...extra } }).success).toBe(false);
      expect(classicSignupSchema.safeParse({ ...classic, payload: { userId, ...extra } }).success).toBe(false);
    }
    expect(classicPurchaseSchema.safeParse(purchase).success).toBe(false);
    for (const change of [{ userId: "" }, { userId: " " }, { orderId: "" }, { orderId: "\t" }, { orderId: "x".repeat(201) },
      { orderAmount: 0 }, { orderAmount: -1 }, { orderAmount: "0.01" }, { currency: 1 }])
      expect(classicPurchaseSchema.safeParse({ ...classic, payload: { ...major, ...change } }).success).toBe(false);
    for (const change of [{ productId: "" }, { programId: "" }, { timestamp: "2026-02-30T00:00:00Z" }])
      expect(classicPurchaseSchema.safeParse({ ...classic, ...change }).success).toBe(false);
  });
});

it("rejects text that would corrupt a customer or change a stored order, invoice or refund key", () => {
  const bind = { ...scope, customerExternalId: "tenant", reservationId: "hold", currency: "RUB",
    periodStart: timestamp, periodEnd: "2026-02-03T00:00:00Z", agreedMinor: "50" };
  const refund = { ...scope, customerExternalId: "tenant", orderId: "invoice", resourceType: "invoice",
    kind: "refund", amountMinor: "50", currency: "RUB", occurredAt: timestamp, evidenceId: "receipt" };
  for (const value of ["bad\0key", "bad\uD800key", "bad\uDC00key", "𠮷-東京"]) {
    const valid = value === "𠮷-東京";
    expect(classicSignupSchema.safeParse({ productId: "shop", timestamp, programId: value,
      payload: { userId: "buyer" } }).success).toBe(valid);
    expect(classicPurchaseSchema.safeParse({ productId: "shop", timestamp,
      payload: { userId: "buyer", orderId: value, orderAmount: 1 } }).success).toBe(valid);
    expect(minorPurchaseRequestSchema.safeParse({ ...purchase, payload: { ...payload,
      customer: { ...payload.customer, name: value } } }).success).toBe(valid);
    expect(referralSnapshotV1Schema.safeParse({ ...snapshot, pricing: { ...pricing, priceVersion: value } }).success).toBe(valid);
    expect(partnerOfferContracts.bind.request.safeParse({ ...bind, invoiceId: value }).success).toBe(valid);
    expect(adjustmentRequestSchema.safeParse({ ...refund, externalOperationId: value }).success).toBe(valid);
  }
});

it("keeps modern offers on digit strings or bps rather than frozen numeric cash", () => {
  const offer = {
    eventType: "purchase",
    purpose: "primary",
    benefitKind: "cash",
    calculation: "fixed",
    fixedAmountMinor: "9007199254740993",
    rateBps: null,
    currency: "JPY",
    currencyExponent: 0,
    durationMode: "once",
    durationMonths: null,
    quantity: null,
    unit: null,
    maxRewardsPerBeneficiary: null,
  };
  expect(programOfferSchema.parse(offer)).toEqual(offer);
  expect(programOfferSchema.safeParse({ ...offer, fixedAmountMinor: 50 }).success).toBe(false);
  const percentage = {
    ...offer,
    calculation: "percentage",
    fixedAmountMinor: null,
    currency: null,
    currencyExponent: null,
    rateBps: 125,
  };
  expect(programOfferSchema.parse(percentage)).toEqual(percentage);
  expect(referralCodeResolutionSchema.safeParse({ ...resolution, offer }).success).toBe(false);
});

describe("frozenBounds", () => {
  it("allows 32 unique rules or no basis and no rules, never a partial set", () => {
    const rules = Array.from({ length: 32 }, (_, i) => ({ ...rule, ruleId: `r${i}` }));
    for (const commission of [{ basis: "base_amount", rules }, { basis: null, rules: [] }]) {
      const input = { ...snapshot, commission };
      expect(referralSnapshotV1Schema.parse(input)).toEqual(input);
    }
    for (const commission of [
      { basis: "payable_amount", rules: [...rules, rule] },
      { basis: "payable_amount", rules: [rule, rule] },
      { basis: "payable_amount", rules: [] },
      { basis: null, rules: [rule] },
    ]) expect(referralSnapshotV1Schema.safeParse({ ...snapshot, commission }).success).toBe(false);
  });

  it("binds cash currency, trigger, first-payment policy and exact native amount to resolution and snapshot", () => {
    const withReward = (reward: object) => ({ ...config, reward: { ...config.reward, ...reward } });
    const withRule = (config: object) => ({ ...snapshot.commission, rules: [{ ...rule, config }] });
    for (const currency of ["USD", "EUR", "GBP", "RUB"]) {
      const input = { ...resolution, currency, commission: withRule(withReward({ currency, amount: 0.000001 })) };
      expect(referralCodeResolutionSchema.parse(input)).toEqual(input);
      const accepted = { ...snapshot, pricing: { ...pricing, currency }, commission: input.commission };
      expect(referralSnapshotV1Schema.parse(accepted)).toEqual(accepted);
    }
    expect(referralCodeResolutionSchema.parse({
      ...resolution, commission: withRule(withReward({ unit: "fixed", amount: 99_999_999.99 })),
    }).commission.rules[0]?.config.reward.amount).toBe(99_999_999.99);
    for (const bad of [
      withReward({ amount: 0.0000001 }), withReward({ amount: 101 }), withReward({ currency: "GBP" }),
      withReward({ unit: "fixed", amount: 0.001 }), withReward({ unit: "fixed", amount: 100_000_000 }),
      withReward({ source: "other" }), { ...config, trigger: { event: "signup" } },
      { ...config, conditions: undefined }, { ...config, conditions: { firstPaidOnly: false } },
    ]) {
      const commission = withRule(bad);
      expect(referralCodeResolutionSchema.safeParse({ ...resolution, commission }).success).toBe(false);
      expect(referralSnapshotV1Schema.safeParse({ ...snapshot, commission }).success).toBe(false);
    }
  });

  it("normalizes only the resolve input and rejects reserved or malformed codes", () => {
    const input = { ...scope, customerExternalId: "buyer", code: "  ABC123 " };
    expect(resolveReferralRequestSchema.parse(input)).toEqual({ ...input, code: "abc123" });
    for (const code of [" HEALTH ", "xx", "a".repeat(33), "абв", "ab-c", "a b c"])
      expect(resolveReferralRequestSchema.safeParse({ ...input, code }).success).toBe(false);
    expect(referralCodeResolutionSchema.safeParse({ ...resolution, canonicalCode: "ABC123" }).success).toBe(false);
  });

  it("recomputes discounts and rejects inconsistent, unsafe and zero pricing without throwing from safeParse", () => {
    for (const change of [
      { baseAmountMinor: 102 }, { baseAmountMinor: 100, discountAmountMinor: 49, payableAmountMinor: 51 },
      { baseAmountMinor: 0, discountAmountMinor: 0, payableAmountMinor: 0 },
      { baseAmountMinor: Number.MAX_SAFE_INTEGER + 1 }, { discountAmountMinor: -1 },
      { payableAmountMinor: 50.1 }, { currency: "CAD" }, { extra: true },
    ]) expect(referralSnapshotV1Schema.safeParse({ ...snapshot, pricing: { ...pricing, ...change } }).success).toBe(false);
    for (const buyerDiscount of [
      { kind: "none" }, { ...snapshot.buyerDiscount, minPurchaseAmountMinor: 102 },
      { ...snapshot.buyerDiscount, percentDecimal: "50.0000000" },
      { kind: "fixed", amountMinor: 51.1, minPurchaseAmountMinor: null },
      { kind: "fixed", amountMinor: 51 }, { kind: "none", amountMinor: 0 },
    ]) expect(referralSnapshotV1Schema.safeParse({ ...snapshot, buyerDiscount }).success).toBe(false);
    for (const buyerDiscount of [{ kind: "none" }, { ...snapshot.buyerDiscount, minPurchaseAmountMinor: 102 }]) {
      const input = { ...snapshot, buyerDiscount, pricing: { ...pricing, buyerDiscountApplicable: false, discountAmountMinor: 0, payableAmountMinor: 101 } };
      expect(referralSnapshotV1Schema.parse(input)).toEqual(input);
    }
    const fixed = { ...snapshot, buyerDiscount: { kind: "fixed", amountMinor: 51, minPurchaseAmountMinor: null } };
    expect(referralSnapshotV1Schema.parse(fixed)).toEqual(fixed);
  });

  it("limits the calculated cash reward, not the buyer's safe-integer base", () => {
    const input = {
      ...snapshot,
      buyerDiscount: { kind: "none" },
      pricing: {
        ...pricing,
        buyerDiscountApplicable: false,
        baseAmountMinor: 19_999_999_998,
        payableAmountMinor: 19_999_999_998,
        discountAmountMinor: 0,
      },
    };
    expect(referralSnapshotV1Schema.parse(input)).toEqual(input);
    input.pricing.baseAmountMinor++;
    input.pricing.payableAmountMinor++;
    expect(referralSnapshotV1Schema.safeParse(input).success).toBe(false);
  });

  it("binds paid amount, scope and UTC acceptance instant, including submillisecond ordering", () => {
    expect(minorPurchaseRequestSchema.parse(purchase)).toEqual(purchase);
    for (const change of [
      { productId: "elsewhere" }, { programId: "other" }, { extra: true },
      { timestamp: "2026-01-02T23:59:59Z" }, { timestamp: "2026-02-30T00:00:00Z" }, { timestamp: "2026-01-03T03:00:00+03:00" },
    ]) expect(minorPurchaseRequestSchema.safeParse({ ...purchase, ...change }).success).toBe(false);
    for (const change of [
      { orderAmountMinor: 51 }, { orderAmountMinor: "50" }, { orderAmountMinor: 0 }, { orderAmountMinor: 50.1 },
      { orderAmount: 0.5 }, { currency: "USD" }, { userId: "клиент" }, { orderId: "a".repeat(201) },
      { customer: { ...payload.customer, secret: true } }, { customer: { ...payload.customer, email: "invalid" } },
    ]) expect(minorPurchaseRequestSchema.safeParse({ ...purchase, payload: { ...payload, ...change } }).success).toBe(false);
    for (const change of [{ extra: true }, { offerVersion: "a".repeat(63) }, { acceptedAt: "2026-01-03T00:00:00.0001Z" },
      { acceptedAt: "invalid" }, { schemaVersion: 2 }, { calculationVersion: 2 }])
      expect(minorPurchaseRequestSchema.safeParse({ ...purchase, payload: { ...payload, referralSnapshot: { ...snapshot, ...change } } }).success).toBe(false);
    const metadata = { schemaVersion: 2, source: "api", orderId: "order", orderAmountMinor: 50, currency: "RUB", referralSnapshot: snapshot };
    expect(purchaseEventMetadataV2Schema.parse(metadata)).toEqual(metadata);
    expect(purchaseEventMetadataV2Schema.safeParse({ ...metadata, orderAmountMinor: 101 }).success).toBe(false);
  });
});

it("validates each acknowledged commission against the exact terms, not just the total", () => {
  const reward = { id: "reward", ruleId: "cash", participantId: "owner", type: "cash", currency: "RUB", config, amountMinor: 25 } as const;
  const ack: PurchaseAck = {
    ...scope, success: true, message: "Purchase tracked successfully.", duplicate: false,
    codeId: "code", orderId: "order", eventId: "event", participantId: "buyer-id", customerExternalId: "buyer",
    referralId: "referral", referrerParticipantId: "owner", rewardIds: ["reward"], rewards: [reward],
  };
  expect(matchesPurchaseAck(purchase, minorPurchaseResponseSchema.parse(ack))).toBe(true);
  expect(matchesPurchaseAck(purchase, { ...ack, participantId: ack.referrerParticipantId })).toBe(false);
  const tinyConfig = { ...config, reward: { ...config.reward, amount: 0.000001 } };
  const tiny = {
    ...purchase,
    payload: {
      ...payload,
      referralSnapshot: {
        ...snapshot,
        commission: { ...snapshot.commission, rules: [{ ...rule, config: tinyConfig }] },
      },
    },
  };
  expect(matchesPurchaseAck(tiny, { ...ack, rewards: [{ ...reward, config: tinyConfig, amountMinor: 0 }] })).toBe(true);
  expect(matchesPurchaseAck(tiny, { ...ack, rewards: [], rewardIds: [] })).toBe(false);
  for (const change of [{ programId: "other" }, { orderId: "other" }, { customerExternalId: "other" }, { codeId: "other" }, { rewards: [], rewardIds: [] }, { rewardIds: ["another"] }])
    expect(matchesPurchaseAck(purchase, { ...ack, ...change })).toBe(false);
  for (const change of [{ ruleId: "other" }, { participantId: "other" }, { amountMinor: 51 }, { config: { ...config, reward: { ...config.reward, validityDays: 2 } } }])
    expect(matchesPurchaseAck(purchase, { ...ack, rewards: [{ ...reward, ...change }] })).toBe(false);
  for (const change of [{ success: false }, { extra: true }, { rewards: [{ ...reward, amountMinor: 10_000_000_000 }] }])
    expect(minorPurchaseResponseSchema.safeParse({ ...ack, ...change }).success).toBe(false);

  const fixed = { ...config, reward: { ...config.reward, unit: "fixed", amount: 0.25 } } as const;
  const commission = { basis: "base_amount", rules: [rule, { ...rule, ruleId: "second", config: fixed }] } as const;
  const request = minorPurchaseRequestSchema.parse({ ...purchase, payload: { ...payload, referralSnapshot: { ...snapshot, commission } } });
  const second = { ...reward, id: "fixed", ruleId: "second", config: fixed };
  const first = { ...reward, amountMinor: 51 };
  const replay = { ...ack, duplicate: true, rewardIds: ["reward", "fixed"], rewards: [second, first] };
  expect(matchesPurchaseAck(request, replay)).toBe(true);
  expect(matchesPurchaseAck(request, { ...replay, rewardIds: ["fixed", "fixed"] })).toBe(false);
  expect(matchesPurchaseAck(request, { ...replay, rewards: [second, { ...first, id: "fixed" }] })).toBe(false);
  expect(matchesPurchaseAck(request, { ...replay, rewards: [first, { ...first, id: "fixed" }] })).toBe(false);
});

it("resolves a buyer benefit independently of commission and rejects external pricing data", () => {
  const { response } = partnerOfferContracts.resolve;
  const terms = {
    codeId: "code", canonicalCode: "abc123", referrerParticipantId: "owner", termsId: "terms",
    validFrom: null, validUntil: null, eligiblePlans: null, minMinor: "500", combine: "exclude",
    usage: "oncePerTenantCode", firstPaidOnly: true, buyerOffer: true, commission: null, accessGrant: null,
  };
  expect(response.parse(terms)).toEqual(terms);
  const commissionOnly = { ...terms, buyerOffer: false, commission: resolution.commission };
  expect(response.parse(commissionOnly)).toEqual(commissionOnly);
  for (const change of [{ buyerOffer: false }, { buyerOffer: "true" }, { buyerOffer: undefined },
    { billingOfferCode: "external" }, { ...commissionOnly, firstPaidOnly: false }])
    expect(response.safeParse({ ...terms, ...change }).success).toBe(false);
});
