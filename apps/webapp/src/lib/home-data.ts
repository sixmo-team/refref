import { formatMinor, type Money } from "@refref/ui/lib/format";
import { useAnalyticsData, type ProgramBreakdown, type ReferrerBreakdown } from "./analytics-data";
import { useConsoleQuery } from "./console";
import { participantName } from "./referral-rows";

export function summarizeHome(
  programs: Pick<ProgramBreakdown, "id" | "name" | "signups" | "paid" | "known">[],
  referrers: Pick<ReferrerBreakdown, "id" | "participant" | "signups" | "paid" | "revenue">[],
  currency: { code: string; exponent: number } | undefined,
) {
  return {
    funnel: programs.filter((item) => item.signups > 0)
      .map(({ id, name, signups, paid, known }) => ({ programId: id, name, signups, paid, known })),
    // The full ranking was computed with bigint. Only chart widths need numbers.
    topReferrers: referrers.slice(0, 8).map((row) => ({
      id: row.id, name: participantName(row.participant, row.id), email: row.participant.email,
      referred: row.signups, paid: row.paid, revenue: row.revenue,
      mainRevenue: Number(row.revenue.find((item) =>
        item.currency === currency?.code && item.exponent === currency.exponent)?.amount ?? 0n),
    })),
  };
}

export interface HomeReferrer {
  id: string;
  name: string;
  email: string | null;
  referred: number;
  paid: number;
  revenue: Money[];
  mainRevenue: number;
}

export function useHomeData(projectId: string, days: number) {
  const data = useAnalyticsData(projectId, { days, grain: "day" });
  const events = useConsoleQuery("events.getAll", { offset: 0 }, projectId);
  const programs = new Map(data.programs.map((program) => [program.id, program.name]));
  const activity = data.activity.map(({ id, kind, at, name, programId, referee, money }) => {
    const where = programs.size > 1 ? ` in ${programs.get(programId) ?? "a Program"}` : "";
    return {
      id: `${kind}-${id}`, at,
      tone: kind === "void" ? "muted" as const : kind === "referral" ? "neutral" as const : "success" as const,
      text: kind === "referral" ? `${name} referred ${referee}${where}`
        : money ? `${name} paid ${formatMinor(money.amount, money.currency, money.exponent)}`
        : `${name} ${kind === "void" ? "had a reward voided" : "earned a reward"}${where}`,
    };
  });
  return {
    ...data, activity,
    ...summarizeHome(data.byProgram, data.byReferrer, data.revenue.currency),
    isLoading: data.isLoading || events.isLoading,
    error: data.error ?? events.error,
    retry() {
      data.retry();
      if (events.error) void events.refetch();
    },
    checklist: {
      program: data.programs.length > 0,
      event: !!events.data?.length,
      widget: data.programs.some((program) => program.enrollmentCount > 0),
      referral: data.hasReferrals,
    },
  };
}
