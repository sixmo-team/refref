import { describe, expect, it } from "vitest";
import { bucketIndex, calendarPeriod, metric, returnRatios, sortReferrers } from "./analytics-data";

// Local times, so the test holds in any time zone.
const local = (day: number, hour = 0, month = 8) =>
  new Date(2026, month, day, hour);

describe("complete native series", () => {
  const dollars = (amount: bigint) => ({ currency: "USD", exponent: 2, amount });
  it("ranks every referrer before display, without rounding adjacent large amounts", () => {
    const rows = Array.from({ length: 101 }, (_, index) => ({
      id: String(index), signups: 101 - index, revenue: [dollars(9007199254740992n)],
    }));
    rows[100]!.revenue = [dollars(9007199254740993n)];
    const ranked = sortReferrers(rows, dollars(1n));
    expect(ranked[0]?.id).toBe("100");
    expect(ranked.at(-1)?.id).toBe("99");
  });

  it("does not mix exponents, loyalty or a missing denominator into return", () => {
    const yen = { currency: "JPY", exponent: 0, amount: 10n };
    expect(returnRatios([dollars(1000n), yen], [dollars(100n), { ...yen, amount: 0n }]))
      .toEqual([{ currency: "USD", exponent: 2, ratio: 10 }]);
    expect(returnRatios([dollars(1000n)], [{ ...dollars(1n), exponent: 0 }])).toEqual([]);
  });

  it("plots only the chart currency and exponent, without comparing incompatible totals", () => {
    const zero = { signups: 0, purchases: 1, rewards: [], rewardCount: 0 };
    const whole = { ...dollars(5n), exponent: 0 };
    const now = { ...zero, revenue: [whole, dollars(1234n)] };
    const before = { ...zero, revenue: [whole] };
    const data = metric("revenue", 1, { ...now, series: [{ ...now, index: 0 }] },
      { ...before, series: [{ ...before, index: 0 }] });
    expect(data.series).toEqual([12.34]);
    expect(data.previousSeries).toEqual([0]);
    expect(data.change).toBeUndefined();
  });

  it("fills gaps, compares partial days, and skips change with zero previous purchases", () => {
    const zero = { signups: 0, purchases: 0, revenue: [], rewards: [], rewardCount: 0 };
    const data = metric("purchases", 3, {
      ...zero, purchases: 101, series: [{ ...zero, index: 2, purchases: 101 }],
    }, { ...zero, series: [] });
    expect(data.series).toEqual([0, 0, 101]);
    expect(data.previousSeries).toEqual([0, 0, 0]);
    expect(data.change).toBeUndefined();
  });
});

describe("calendarPeriod", () => {
  const now = local(30, 15).getTime();

  it("starts each day bucket at local midnight and ends the last one now", () => {
    const period = calendarPeriod(now, 7, "day");
    expect(new Date(period.start)).toEqual(local(24));
    expect(period.buckets).toHaveLength(7);
    expect(period.buckets[0]).toEqual({ start: local(24), end: local(25) });
    expect(period.buckets.at(-1)).toEqual({
      start: local(30),
      end: local(30, 15),
    });
  });

  it("compares with the same span before, as far into its last day", () => {
    const period = calendarPeriod(now, 7, "day");
    expect(new Date(period.previousStart)).toEqual(local(17));
    expect(new Date(period.previousEnd)).toEqual(local(23, 15));
    expect(period.previousBuckets[0]).toEqual({
      start: local(17),
      end: local(18),
    });
    expect(period.previousBuckets.at(-1)?.end).toEqual(local(23, 15));
  });

  it("builds weeks of seven days that never overlap", () => {
    const period = calendarPeriod(now, 30, "week");
    expect(period.buckets.map((bucket) => bucket.start)).toEqual([
      local(1),
      local(8),
      local(15),
      local(22),
      local(29),
    ]);
    for (const [index, bucket] of period.buckets.entries())
      expect(bucket.end).toEqual(
        period.buckets[index + 1]?.start ?? local(30, 15),
      );
  });

  it("finds the bucket of a moment, or none", () => {
    const { buckets } = calendarPeriod(now, 7, "day");
    // Just before midnight belongs to the day before.
    expect(bucketIndex(buckets, local(25, 0))).toBe(1);
    expect(bucketIndex(buckets, new Date(local(25).getTime() - 1))).toBe(0);
    expect(bucketIndex(buckets, local(23, 23))).toBe(-1);
    expect(bucketIndex(buckets, local(30, 16))).toBe(-1);
  });
});

it("compares complete signups, never compares an absent period and ranks in the chart currency", () => {
  const totals = { signups: 1, purchases: 100, revenue: [], rewards: [], rewardCount: 0 };
  const current = { ...totals, signups: 2, series: [{ ...totals, index: 4 }, { ...totals, index: 5 }] };
  expect(metric("signups", 7, current, { ...totals, series: [{ ...totals, index: 3 }] })).toMatchObject({
    count: 2, previousCount: 1, change: 1, series: [0, 0, 0, 0, 1, 1, 0], previousSeries: [0, 0, 0, 1, 0, 0, 0],
  });
  expect(metric("purchases", 7, current, undefined).change).toBeUndefined();
  const usd = { currency: "USD", exponent: 2, amount: 80000n };
  const jpy = { currency: "JPY", exponent: 0, amount: 100000n };
  expect(sortReferrers([{ id: "yen", signups: 3, revenue: [jpy] }, { id: "usd", signups: 1, revenue: [usd] }], usd)
    .map(row => row.id)).toEqual(["usd", "yen"]);
});
