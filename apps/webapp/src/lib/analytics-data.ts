import { useMemo, useState } from "react";
import type { ConsoleResponse } from "@refref/api-contracts/apps/v1";
import {
  formatTotals,
  mainCurrencyTotal,
  sumByCurrency,
  type Money,
} from "@refref/ui/lib/format";
import { useConsoleQuery } from "./console";

type Program = ConsoleResponse<"program.getAll">[number];
type Report = ConsoleResponse<"analytics.period">;
type Period = Report["current"];
export type ReferrerBreakdown = Period["byReferrer"][number];
export type BreakdownTotals = Pick<ReferrerBreakdown,
  "signups" | "known" | "paid" | "purchases" | "revenue" | "rewards" | "referralRewards" | "custom" | "adjustments"
>;
export type ProgramBreakdown = BreakdownTotals & {
  id: string;
  name: string;
  kind: Program["kind"];
  enrolled: number;
};

export type Grain = "day" | "week";

/** A chart bucket: its start and its end (exclusive). */
export interface Bucket {
  start: Date;
  end: Date;
}

/**
 * The last `days` calendar days, today included, and the same span before
 * them. Days start at local midnight, so a bucket is one calendar day (or
 * seven, for a week) and the labels of two buckets never overlap.
 */
export interface CalendarPeriod {
  /** Local midnight of the first day. The period ends now. */
  start: number;
  previousStart: number;
  /**
   * Now moved back by `days` days, so the previous period is as long as
   * the current one, which ends partway through today.
   */
  previousEnd: number;
  buckets: Bucket[];
  /** The buckets of the previous period, at the same day offsets. */
  previousBuckets: Bucket[];
}

/** `time` moved by `days` calendar days, at the same local clock time. */
function addDays(time: number, days: number): number {
  const date = new Date(time);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

/** The period of the last `days` days up to `now`, in `grain` buckets. */
export function calendarPeriod(
  now: number,
  days: number,
  grain: Grain,
): CalendarPeriod {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const start = addDays(today.getTime(), 1 - days);
  const previousStart = addDays(start, -days);
  const previousEnd = addDays(now, -days);
  const size = grain === "week" ? 7 : 1;
  // Weeks run from the first day; the last one ends with today.
  const bucketsFrom = (from: number, to: number) =>
    Array.from({ length: Math.ceil(days / size) }, (_, index) => ({
      start: new Date(addDays(from, index * size)),
      end: new Date(
        Math.min(addDays(from, Math.min((index + 1) * size, days)), to),
      ),
    }));
  return {
    start,
    previousStart,
    previousEnd,
    buckets: bucketsFrom(start, now),
    previousBuckets: bucketsFrom(previousStart, previousEnd),
  };
}

/** The index of the bucket that holds `date`, or -1. */
export const bucketIndex = (buckets: Bucket[], date: Date): number =>
  buckets.findIndex((bucket) => date >= bucket.start && date < bucket.end);

export interface MetricData {
  count: number;
  previousCount: number;
  money?: Money[];
  previousMoney?: Money[];
  currency?: { code: string; exponent: number };
  change?: number;
  series: number[];
  previousSeries: number[];
}

const change = (current: number, previous: number) =>
  previous === 0 ? undefined : (current - previous) / previous;

export function returnRatios(revenue: Money[], rewards: Money[]) {
  const income = sumByCurrency(revenue);
  return sumByCurrency(rewards).flatMap(({ amount, currency, exponent }) => {
    const paid = income.find((m) => m.currency === currency && m.exponent === exponent);
    return !paid || amount <= 0n ? [] : [
      { currency, exponent, ratio: Number(paid.amount) / Number(amount) },
    ];
  });
}

function amountIn(money: Money[], main: Money | undefined) {
  if (!main) return 0n;
  return money.find((m) => m.currency === main.currency && m.exponent === main.exponent)?.amount ?? 0n;
}

/** All rows go to the CSV. Only the displayed ranking is capped. */
export function sortReferrers<T extends { id: string; signups: number; revenue: Money[] }>(
  rows: T[], main: Money | undefined,
) {
  return [...rows].sort((a, b) => {
    const left = amountIn(a.revenue, main);
    const right = amountIn(b.revenue, main);
    return left === right
      ? b.signups - a.signups || a.id.localeCompare(b.id)
      : left < right ? 1 : -1;
  });
}

type Metric = "signups" | "purchases" | "revenue" | "rewards";
type Measures = Pick<Period, "signups" | "purchases" | "revenue" | "rewards" | "rewardCount">;
type Series = Measures & { series: (Measures & { index: number })[] };

export function metric(
  key: Metric, length: number, current: Series | undefined, previous: Series | undefined,
): MetricData {
  const count = key === "rewards" ? "rewardCount" : key === "revenue" ? "purchases" : key;
  const money = key === "revenue" || key === "rewards" ? key : undefined;
  const now = money ? current?.[money] ?? [] : [];
  const before = money ? previous?.[money] ?? [] : [];
  const main = mainCurrencyTotal(now) ?? mainCurrencyTotal(before);
  const series = (period: Series | undefined) => {
    const values = Array<number>(length).fill(0);
    for (const point of period?.series ?? []) {
      values[point.index] = money
        ? Number(amountIn(point[money], main)) / 10 ** (main?.exponent ?? 0)
        : point[count];
    }
    return values;
  };
  const total = current?.[count] ?? 0;
  const prior = previous?.[count] ?? 0;
  const same = (m: Money) => main && m.currency === main.currency && m.exponent === main.exponent;
  return {
    count: total, previousCount: prior, series: series(current), previousSeries: series(previous),
    ...(money && { money: now, previousMoney: before }),
    ...(main && { currency: { code: main.currency, exponent: main.exponent } }),
    change: !money ? change(total, prior) : now.every(same) && before.every(same)
      ? change(Number(amountIn(now, main)), Number(amountIn(before, main))) : undefined,
  };
}

/** One clock for all comparisons, including a retry or change of period. */
export function usePeriod(
  projectId: string, days: number | undefined, grain: Grain, programId?: string, clock?: number,
) {
  const [opened] = useState(() => Date.now());
  const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const now = clock ?? opened;
  const period = useMemo(() => calendarPeriod(now, days ?? 30, grain), [now, days, grain]);
  const query = useConsoleQuery("analytics.period", {
    programId, grain, timeZone,
    end: new Date(now).toISOString(),
    ...(days === undefined ? { start: "all" } : {
      start: new Date(period.start).toISOString(),
      previousStart: new Date(period.previousStart).toISOString(),
      previousEnd: new Date(period.previousEnd).toISOString(),
    }),
  }, projectId);
  return { query, period };
}

export interface AnalyticsData {
  programs: Program[];
  programId?: string;
  hasReferrals: boolean;
  hasRewards: boolean;
  isLoading: boolean;
  error: Error | null;
  retry: () => void;
  periodStart: Date;
  buckets: Bucket[];
  signups: MetricData;
  purchases: MetricData;
  revenue: MetricData;
  rewards: MetricData;
  returnOnRewards: {
    ratios: { currency: string; ratio: number }[];
    change?: number;
  };
  byProgram: ProgramBreakdown[];
  byReferrer: ReferrerBreakdown[];
  activity: Report["activity"];
  repeatBuyers: number;
  referralRewards: Money[];
  adjustments: Money[];
  custom: Period["custom"];
}

export function useAnalyticsData(
  projectId: string,
  { days, program, grain }: { days: number; program?: string; grain: Grain },
): AnalyticsData {
  const programs = useConsoleQuery("program.getAll", {}, projectId);
  const { query, period } = usePeriod(projectId, days, grain, program);
  const data = useMemo(() => {
    const current = query.data?.current;
    const previous = query.data?.previous;
    const ratios = returnRatios(current?.revenue ?? [], current?.referralRewards ?? []);
    const prior = returnRatios(previous?.revenue ?? [], previous?.referralRewards ?? []);
    const a = ratios[0];
    const b = prior[0];
    const stats = (key: Metric) => metric(key, period.buckets.length, current, previous);
    const totals = new Map(current?.byProgram.map((row) => [row.id, row]));
    const byProgram = (programs.data ?? [])
      .filter((item) => !program || item.id === program)
      .map((item) => ({
        id: item.id, name: item.name, enrolled: item.enrollmentCount, kind: item.kind,
        ...(totals.get(item.id) ?? {
          signups: 0, known: 0, paid: 0, purchases: 0, revenue: [], rewards: [],
          referralRewards: [], adjustments: [], custom: [],
        }),
      }))
      .sort((a, b) => b.signups - a.signups || b.purchases - a.purchases);
    return {
      programs: programs.data ?? [], programId: program,
      hasReferrals: query.data?.hasReferrals ?? false,
      hasRewards: query.data?.hasRewards ?? false,
      periodStart: new Date(period.start), buckets: period.buckets,
      signups: stats("signups"), purchases: stats("purchases"),
      revenue: stats("revenue"), rewards: stats("rewards"),
      byProgram,
      byReferrer: sortReferrers(current?.byReferrer ?? [], mainCurrencyTotal(current?.revenue ?? [])),
      referralRewards: current?.referralRewards ?? [],
      repeatBuyers: current?.repeatBuyers ?? 0,
      activity: query.data?.activity ?? [],
      adjustments: current?.adjustments ?? [],
      custom: current?.custom ?? [],
      returnOnRewards: {
        ratios,
        change: a && b && ratios.length === 1 && prior.length === 1 &&
          a.currency === b.currency && a.exponent === b.exponent ? change(a.ratio, b.ratio) : undefined,
      },
    };
  }, [programs.data, program, query.data, period]);
  return {
    ...data, isLoading: programs.isLoading || query.isLoading, error: programs.error ?? query.error,
    retry() {
      if (programs.error) void programs.refetch();
      if (query.error) void query.refetch();
    },
  };
}

/** Revenue ÷ rewards as "4.2×", one per currency; "-" when unknown. */
export function formatReturn(
  items: { currency: string; ratio: number }[],
): string {
  if (items.length === 0) return "-";
  const [only] = items;
  if (items.length === 1 && only) return `${only.ratio.toFixed(1)}×`;
  return items
    .map((item) => `${item.ratio.toFixed(1)}× ${item.currency}`)
    .join(" · ");
}

/** Money totals, one per currency; "0" for none ("-" means unknown). */
export const moneyText = (items: Money[]): string =>
  items.length === 0 ? "0" : formatTotals(sumByCurrency(items));
