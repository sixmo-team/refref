import { z } from "zod";
import { halfUp, majorToMinor } from "./referral-values";

// Only the classic and frozen partner contracts use two decimal places.
export const MAX_REWARD_MINOR = 9_999_999_999;
export const partnerRewardPattern = /^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/;
export const partnerPercentPattern = /^(?:100(?:\.0{1,6})?|(?:0|[1-9]\d?)(?:\.\d{1,6})?)$/;

const minor = z.int().nonnegative();
export const buyerDiscountSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("fixed"), amountMinor: minor, minPurchaseAmountMinor: minor.nullable() }),
  z.strictObject({
    kind: z.literal("percent"),
    percentDecimal: z.string().regex(partnerPercentPattern),
    minPurchaseAmountMinor: minor.nullable(),
  }),
]);
export type BuyerDiscount = z.infer<typeof buyerDiscountSpecSchema>;

export function validPartnerRate(unit: "fixed" | "percentage" | "percent", amount: number) {
  return (unit === "fixed" ? partnerRewardPattern : partnerPercentPattern).test(String(amount));
}

export function checkedMinor(value: number | bigint): number {
  if (typeof value === "bigint") value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError("Expected a non-negative safe integer in minor units");
  return value;
}

export function decimalToMinor(value: string): number {
  if (!partnerRewardPattern.test(value)) throw new RangeError("Invalid native reward amount");
  return Number(majorToMinor(value, 2));
}

export function minorToDecimal(value: number): string {
  const minor = checkedMinor(value);
  if (minor > MAX_REWARD_MINOR) throw new RangeError("Native reward exceeds the native limit");
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}

/** A six-place percentage is a fraction of 100,000,000, not a basis-point rate. */
export function percentOfBigMinor(baseMinor: bigint, percent: string): bigint {
  if (!partnerPercentPattern.test(percent)) throw new RangeError("Invalid percentage");
  return halfUp(baseMinor * BigInt(majorToMinor(percent, 6)!), 100_000_000n);
}

export function percentOfMinor(baseMinor: number, percent: string): number {
  return Number(percentOfBigMinor(BigInt(checkedMinor(baseMinor)), percent));
}

export function buyerDiscountMinor(spec: BuyerDiscount, base: number): number {
  checkedMinor(base);
  if (spec.kind === "none") return 0;
  if (spec.minPurchaseAmountMinor !== null && base < checkedMinor(spec.minPurchaseAmountMinor))
    return 0;
  return spec.kind === "fixed"
    ? Math.min(base, checkedMinor(spec.amountMinor))
    : percentOfMinor(base, spec.percentDecimal);
}

// Number.toString preserves the classic wire's decimal, including exponent notation.
function classicRatio(value: number): [bigint, bigint] {
  if (!Number.isFinite(value)) throw new RangeError("Invalid classic amount");
  const [mantissa, power = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const digits = BigInt(whole! + fraction);
  const exponent = Number(power) - fraction.length;
  return exponent >= 0
    ? [digits * 10n ** BigInt(exponent), 1n]
    : [digits, 10n ** BigInt(-exponent)];
}

/** Fixed major, or a percentage of the unrounded major purchase. Signed ties round away from zero. */
export function legacyRewardMinor(amount: number, purchaseMajor?: number): number {
  const [n, d] = classicRatio(amount);
  // In percentage mode the /100 rate cancels the ×100 conversion to minor.
  const [base, scale]: [bigint, bigint] =
    purchaseMajor === undefined ? [100n, 1n] : classicRatio(purchaseMajor);
  const numerator = n * base;
  const minor = halfUp(numerator < 0n ? -numerator : numerator, d * scale);
  if (minor > MAX_REWARD_MINOR) throw new RangeError("Classic reward exceeds the native limit");
  return Number(numerator < 0n ? -minor : minor);
}
