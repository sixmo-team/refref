import { describe, expect, it } from "vitest";
import { halfUp, majorToMinor, minorUnitsSchema } from "./referral-values";
import {
  buyerDiscountMinor,
  checkedMinor,
  decimalToMinor,
  legacyRewardMinor,
  minorToDecimal,
  percentOfMinor,
  percentOfBigMinor,
} from "./partner-money";

describe("offerMath", () => {
  it("rounds only after multiplying by the bigint paid amount", () => {
    expect(percentOfBigMinor(5n, "10")).toBe(1n);
    expect(percentOfBigMinor(4n, "10")).toBe(0n);
    expect(percentOfBigMinor(9223372036854775807n, "10")).toBe(922337203685477581n);
    expect(percentOfBigMinor(50_000_000n, "0.000001")).toBe(1n);
    expect(decimalToMinor("1.15")).toBe(115);
    expect(() => decimalToMinor("1.155")).toThrow(RangeError);
  });
});

describe("frozenBounds", () => {
  it("rounds only the final minor unit and keeps rates smaller than one bps", () => {
    expect(percentOfMinor(101, "50")).toBe(51);
    expect(percentOfMinor(1, "50")).toBe(1);
    expect(percentOfMinor(3, "50")).toBe(2);
    expect(percentOfMinor(123_456_789, "0.000001")).toBe(1);
    expect(() => percentOfMinor(100, "1e2")).toThrow();
    expect(() => percentOfMinor(-125, "50")).toThrow();
    expect(percentOfMinor(101, "2.5")).toBe(3);
    expect(percentOfMinor(100_000_000, "0.000001")).toBe(1);
    expect(percentOfMinor(1, "0.000001")).toBe(0);
    expect(percentOfMinor(Number.MAX_SAFE_INTEGER, "50")).toBe(4_503_599_627_370_496);
    expect(percentOfMinor(Number.MAX_SAFE_INTEGER, "100.000000")).toBe(Number.MAX_SAFE_INTEGER);
    for (const rate of ["100.000001", "1.0000000", "1e2", "01", "-1", ".5", " 50"])
      expect(() => percentOfMinor(101, rate)).toThrow();
    for (const base of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() => percentOfMinor(base, "50")).toThrow();
  });

  it("enforces two decimal native cash without rounding or coercion", () => {
    expect(decimalToMinor("99999999.99")).toBe(9_999_999_999);
    expect(decimalToMinor("0.1")).toBe(10);
    expect(minorToDecimal(101)).toBe("1.01");
    expect(minorToDecimal(9_999_999_999)).toBe("99999999.99");
    expect(() => minorToDecimal(10_000_000_000)).toThrow();
    expect(() => minorToDecimal(-125)).toThrow();
    expect(checkedMinor(101n)).toBe(101);
    expect(() => checkedMinor(-125)).toThrow();
    expect(() => checkedMinor(9_007_199_254_740_992n)).toThrow();
    expect(() => decimalToMinor("100000000.00")).toThrow();
    expect(() => decimalToMinor("-1.25")).toThrow();
    for (const amount of ["100000000", "0.001", "-1", "1.", "00.01", " 1", "1e1"])
      expect(() => decimalToMinor(amount)).toThrow();
  });

  it("applies the threshold before discounting and caps a fixed discount at the base", () => {
    const spec = { kind: "percent", percentDecimal: "50", minPurchaseAmountMinor: 101 } as const;
    expect(buyerDiscountMinor({ kind: "none" }, 101)).toBe(0);
    expect(buyerDiscountMinor({ kind: "none" }, 100)).toBe(0);
    expect(buyerDiscountMinor({ ...spec, minPurchaseAmountMinor: null }, 101)).toBe(51);
    expect(buyerDiscountMinor(spec, 100)).toBe(0);
    expect(buyerDiscountMinor(spec, 101)).toBe(51);
    expect(buyerDiscountMinor({ kind: "fixed", amountMinor: 102, minPurchaseAmountMinor: null }, 101)).toBe(101);
    expect(() => buyerDiscountMinor({ ...spec, minPurchaseAmountMinor: -1 }, 101)).toThrow();
  });
});

it("rounds signed classic ties away from zero without rounding a subcent base first", () => {
  expect(legacyRewardMinor(-0.005)).toBe(-1);
  expect(legacyRewardMinor(1.005)).toBe(101);
  expect(legacyRewardMinor(50, 0.025)).toBe(1);
  expect(legacyRewardMinor(-50, 0.03)).toBe(-2);
  expect(legacyRewardMinor(1e-7, 5e6)).toBe(1);
  expect(legacyRewardMinor(1e-7, 10)).toBe(0);
  expect(legacyRewardMinor(-1e-7)).toBe(0);
  expect(legacyRewardMinor(50, 0)).toBe(0);
  expect(legacyRewardMinor(-99_999_999.99)).toBe(-9_999_999_999);
  expect(() => legacyRewardMinor(-99_999_999.995)).toThrow();
  expect(() => legacyRewardMinor(NaN)).toThrow();
  expect(() => legacyRewardMinor(1, Infinity)).toThrow();
});

it("keeps native exponent 0/6, bps and bigint digit strings outside the partner wire", () => {
  expect(majorToMinor("101", 0)).toBe("101");
  expect(majorToMinor("101.1", 0)).toBeUndefined();
  expect(majorToMinor("1.234567", 6)).toBe("1234567");
  expect(halfUp(101n * 5000n, 10000n)).toBe(51n);
  expect(minorUnitsSchema.parse("9223372036854775807")).toBe("9223372036854775807");
  expect(minorUnitsSchema.safeParse("9223372036854775808").success).toBe(false);
  expect(minorUnitsSchema.safeParse(1).success).toBe(false);
});
