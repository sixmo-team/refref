import { useMemo } from "react";
import type { Money } from "@refref/ui/lib/format";
import { usePeriod } from "../../lib/analytics-data";

export interface ProgramActivity {
  referralsDaily: number[];
  rewardsDaily: number[];
  referrals: number;
  known: number;
  purchased: number;
  rewarded: number;
  revenue: Money[];
  rewardValue: Money[];
  rewards: number;
  beneficiaries: number;
  previous: { referrals: number; rewards: number };
  byRule: Map<string, { count: number; value: Money[] }>;
}

export function useProgramActivity(projectId: string, days?: number, programId?: string, clock?: number) {
  const { query } = usePeriod(projectId, days, "day", programId, clock);
  const activity = useMemo(() => {
    const programs = new Map(query.data?.current.byProgram.map((row) => [row.id, row]));
    const previous = new Map(query.data?.previous.byProgram.map((row) => [row.id, row]));
    return (id: string): ProgramActivity => {
      const row = programs.get(id);
      const prior = previous.get(id);
      const referralsDaily = Array<number>(days ?? 0).fill(0);
      const rewardsDaily = Array<number>(days ?? 0).fill(0);
      for (const point of row?.series ?? []) {
        referralsDaily[point.index] = point.signups;
        rewardsDaily[point.index] = point.rewardCount;
      }
      return {
        referralsDaily, rewardsDaily,
        referrals: row?.signups ?? 0, known: row?.known ?? 0, purchased: row?.paid ?? 0,
        rewarded: row?.rewarded ?? 0, revenue: row?.revenue ?? [], rewardValue: row?.rewards ?? [],
        rewards: row?.rewardCount ?? 0, beneficiaries: row?.beneficiaries ?? 0,
        previous: { referrals: prior?.signups ?? 0, rewards: prior?.rewardCount ?? 0 },
        byRule: new Map(row?.byRule.map((rule) => [rule.id, rule])),
      };
    };
  }, [query.data, days]);
  return { activity, isLoading: query.isLoading, error: query.error, retry: query.refetch };
}
