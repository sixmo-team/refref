import type { ConsoleRequest, ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { partnerSchema, schema } from "@refref/coredb";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { adjustedAmountSql } from "./ledger.js";
import { nativePurchaseScope } from "./partner/scope.js";
import { fail, type Transaction } from "./service.js";

type Report = ConsoleResponse<"analytics.period">;
type Period = Report["current"];
type Program = Period["byProgram"][number];
type Referrer = Period["byReferrer"][number];
type Totals = Omit<Period, "series" | "byProgram" | "byReferrer">;
type Money = Totals["revenue"][number];

// A positive native purchase is conclusive. A negative is not, if the native
// ledger cannot cover this buyer or an active manifest reports missing facts.
export async function coveredBuyer(tx: Transaction, projectId: string, buyer: SQL) {
  const mode = await nativePurchaseScope(tx, projectId, undefined);
  if (mode === "denied") return sql`false`;
  const admitted = mode === "native" ? sql`true` : sql`exists (
    select 1 from ${partnerSchema.purchaseScope} s join ${partnerSchema.purchaseDomain} d
      on d.project_id = s.project_id and d.id = s.domain_id
    where s.project_id = ${projectId} and s.participant_id = ${buyer} and d.engine = 'native')`;
  return sql`(${admitted} and not exists (
    select 1 from ${schema.paidHistoryEvidence} e
    where e.project_id = ${projectId} and e.participant_id = ${buyer}
      and (not e.complete or jsonb_array_length(e.purchase_keys) > 0)
      and not exists (select 1 from ${schema.paidHistoryEvidence} newer
        where newer.project_id = e.project_id and newer.supersedes_evidence_id = e.id)))`;
}

const empty = (): Totals => ({
  signups: 0, known: 0, paid: 0, rewarded: 0, repeatBuyers: 0, purchases: 0,
  rewardCount: 0, revenue: [], rewards: [], referralRewards: [], adjustments: [], custom: [],
});
function addMoney(items: Money[], currency: string, exponent: number, amount: bigint) {
  const total = items.find((m) => m.currency === currency && m.exponent === exponent);
  if (total) total.amount += amount;
  else items.push({ currency, exponent, amount });
}

type Group = { prior: boolean; slot: number; program: string; referrer: string | null; n: number };

// SQL groups each fact independently. Only grouped integer amounts and counts
// travel to the service; the same groups feed the series and both breakdowns.
function rollup(all: boolean) {
  const result: Period = { ...empty(), series: [], byProgram: [], byReferrer: [] };
  const programs = new Map<string, Program>();
  const referrers = new Map<string, Totals>();
  const series = new Map<number, Period["series"][number]>();
  function accumulate(row: Group, add: (target: Totals) => void) {
    let program = programs.get(row.program);
    if (!program) {
      program = { ...empty(), id: row.program, beneficiaries: 0, series: [], byRule: [] };
      programs.set(program.id, program);
    }
    add(result);
    add(program);
    if (!all) {
      let point = series.get(row.slot);
      if (!point) {
        point = { ...empty(), index: row.slot };
        series.set(row.slot, point);
      }
      const signups = point.signups;
      const rewards = point.rewardCount;
      add(point);
      if (point.signups !== signups || point.rewardCount !== rewards) {
        let daily = program.series.find((item) => item.index === row.slot);
        if (!daily) {
          daily = { index: row.slot, signups: 0, rewardCount: 0 };
          program.series.push(daily);
        }
        daily.signups += point.signups - signups;
        daily.rewardCount += point.rewardCount - rewards;
      }
    }
    if (row.referrer) {
      let referrer = referrers.get(row.referrer);
      if (!referrer) {
        referrer = empty();
        referrers.set(row.referrer, referrer);
      }
      add(referrer);
    }
    return program;
  }
  function finish(people: Map<string, Referrer["participant"]>) {
    result.series = [...series.values()].sort((a, b) => a.index - b.index);
    for (const program of programs.values()) {
      program.series.sort((a, b) => a.index - b.index);
      result.byProgram.push(program);
    }
    for (const [id, totals] of referrers) {
      const participant = people.get(id);
      if (!participant) throw new Error("Missing referrer in the project snapshot.");
      result.byReferrer.push({ id, participant, ...totals });
    }
    return result;
  }
  return { accumulate, finish, referrers, programs };
}

export async function periodFacts(
  tx: Transaction,
  { projectId, programId, start, end, previousStart, previousEnd, grain, timeZone }:
    ConsoleRequest<"analytics.period"> & { projectId: string },
): Promise<Report> {
  if (programId) {
    const [program] = await tx.select({ id: schema.program.id }).from(schema.program)
      .where(and(eq(schema.program.projectId, projectId), eq(schema.program.id, programId)));
    if (!program) fail("not_found", "Program not found.");
  }
  const [zone] = await tx.execute(sql`select 1 from pg_timezone_names where lower(name) = lower(${timeZone}) limit 1`);
  if (!zone) fail("invalid", "Unknown calendar time zone.");
  const all = start === "all";
  const windows = all ? sql`(false, '-infinity'::timestamptz, ${end}::timestamptz)` : sql`
    (false, ${start}::timestamptz, ${end}::timestamptz),
    (true, ${previousStart}::timestamptz, ${previousEnd}::timestamptz)`;
  const ranges = sql`windows(prior, lo, hi) as (values ${windows})`;
  // Subtract local dates, not seconds. A day may span 23 or 25 hours.
  const bucket = (date: SQL) => all ? sql`0::int` : sql`
    ((${date} at time zone ${timeZone})::date - (w.lo at time zone ${timeZone})::date) / ${grain === "week" ? 7 : 1}::int`;
  const current = rollup(all);
  const previous = rollup(all);
  const referrals = sql`refs as (
    select r.* from ${schema.referral} r where r.project_id = ${projectId}
      ${programId ? sql`and r.program_id = ${programId}` : sql``}
      and not exists (select 1 from ${schema.referralVoid} v where v.project_id = r.project_id and v.referral_id = r.id))`;
  const covered = await coveredBuyer(tx, projectId, sql`r.referee_participant_id`);
  const signups = await tx.execute<Group & { paid: number; known: number; repeat: number; rewarded: number }>(sql`
    with ${ranges}, ${referrals}
    select w.prior, ${bucket(sql`r.binding_occurred_at`)} as slot,
      r.program_id as program, r.referrer_participant_id as referrer, count(*)::int as n,
      (count(*) filter (where buys.n > 0))::int as paid,
      (count(*) filter (where buys.n > 0 or ${covered}))::int as known,
      (count(*) filter (where buys.n > 1))::int as repeat,
      (count(*) filter (where exists (
        select 1 from ${schema.earnedReward} e where e.project_id = r.project_id and e.program_id = r.program_id
          and e.participant_id = r.referee_participant_id and e.beneficiary_role = 'referrer'
          and not exists (select 1 from ${schema.rewardVoid} v where v.project_id = e.project_id and v.reward_id = e.id)
      )))::int as rewarded
    from refs r join windows w on r.binding_occurred_at >= w.lo and r.binding_occurred_at < w.hi
    cross join lateral (select count(*) as n from (select 1 from ${schema.purchase} p
      where p.project_id = r.project_id and p.participant_id = r.referee_participant_id limit 2) found) buys
    group by 1, 2, 3, 4`);
  for (const row of signups) (row.prior ? previous : current).accumulate(row, (totals) => {
    totals.signups += row.n;
    totals.paid += row.paid;
    totals.known += row.known;
    totals.repeatBuyers += row.repeat;
    totals.rewarded += row.rewarded;
  });

  const sales = await tx.execute<Group & { currency: string; exponent: number; amount: string }>(sql`
    with ${ranges}, ${referrals}
    select w.prior, ${bucket(sql`p.paid_at`)} as slot,
      r.program_id as program, r.referrer_participant_id as referrer, p.currency, p.currency_exponent as exponent,
      count(*)::int as n, sum(p.paid_amount_minor)::text as amount
    from ${schema.purchase} p join refs r on r.project_id = p.project_id and r.referee_participant_id = p.participant_id
    join windows w on p.paid_at >= w.lo and p.paid_at < w.hi
    group by 1, 2, 3, 4, 5, 6 order by 5, 6`);
  for (const row of sales) {
    const amount = BigInt(row.amount);
    (row.prior ? previous : current).accumulate(row, (totals) => {
      totals.purchases += row.n;
      addMoney(totals.revenue, row.currency, row.exponent, amount);
    });
  }

  // This is rewardLedger's non-void branch. Aggregate the numeric expression
  // directly: casting a sum of minor units back to bigint would overflow.
  const rewards = await tx.execute<Group & {
    rule: string | null; role: string; currency: string | null; exponent: number | null;
    amount: string | null; unit: string | null; name: string; quantity: string;
  }>(sql`with ${ranges}, earned as (
      select w.prior, ${bucket(sql`earned_reward.created_at`)} as slot,
        program_id as program, rule_id as rule, beneficiary_role as role,
        beneficiary_participant_id as beneficiary, currency, currency_exponent as exponent,
        ${adjustedAmountSql} as amount,
        case when benefit_kind = 'custom' then typed_benefit_snapshot->>'customUnitId' end as unit,
        case when benefit_kind = 'custom' then (typed_benefit_snapshot->>'quantity')::numeric end as quantity
      from ${schema.earnedReward} join windows w on created_at >= w.lo and created_at < w.hi
      where project_id = ${projectId} ${programId ? sql`and program_id = ${programId}` : sql``}
        and not exists (select 1 from ${schema.rewardVoid} v where v.project_id = earned_reward.project_id and v.reward_id = earned_reward.id)
    )
    select e.prior, e.slot, e.program, e.rule, e.role,
      case when e.role = 'referrer' then e.beneficiary end as referrer,
      e.currency, e.exponent, e.unit, u.name_plural as name,
      sum(e.quantity)::text as quantity, sum(e.amount)::text as amount, count(*)::int as n
    from earned e left join ${schema.customUnit} u on u.project_id = ${projectId} and u.id = e.unit
    group by 1,2,3,4,5,6,7,8,9,10
    union all
    select prior, null, program, null, null, null, null, null, null, null, null, null,
      count(distinct beneficiary)::int from earned group by prior, program
    order by 4 nulls last, 7, 8`);
  for (const row of rewards) {
    const target = row.prior ? previous : current;
    if (!row.rule) {
      const program = target.programs.get(row.program);
      if (program) program.beneficiaries = row.n;
      continue;
    }
    const amount = row.amount === null ? null : BigInt(row.amount);
    const program = target.accumulate(row, (totals) => {
      totals.rewardCount += row.n;
      if (amount !== null && row.currency && row.exponent !== null) {
        addMoney(totals.rewards, row.currency, row.exponent, amount);
        if (row.role !== "subject") addMoney(totals.referralRewards, row.currency, row.exponent, amount);
      }
      if (row.unit) {
        const existing = totals.custom.find((item) => item.id === row.unit);
        if (existing) existing.quantity += BigInt(row.quantity);
        else totals.custom.push({ id: row.unit, name: row.name, quantity: BigInt(row.quantity) });
      }
    });
    let rule = program.byRule.at(-1);
    if (rule?.id !== row.rule) {
      rule = { id: row.rule, count: 0, value: [] };
      program.byRule.push(rule);
    }
    rule.count += row.n;
    if (amount !== null && row.currency && row.exponent !== null)
      addMoney(rule.value, row.currency, row.exponent, amount);
  }
  const adjustments = await tx.execute<Group & { amount: string; currency: string; exponent: number }>(sql`
    with ${ranges}
    select w.prior, ${bucket(sql`a.created_at`)} as slot, e.program_id as program,
      case when e.beneficiary_role = 'referrer' then e.beneficiary_participant_id end as referrer,
      a.currency, e.currency_exponent as exponent, sum(a.signed_amount_minor)::text as amount
    from ${schema.rewardAdjustment} a join ${schema.earnedReward} e on e.project_id = a.project_id and e.id = a.reward_id
    join windows w on a.created_at >= w.lo and a.created_at < w.hi
    where a.project_id = ${projectId} ${programId ? sql`and e.program_id = ${programId}` : sql``}
    group by 1,2,3,4,5,6`);
  for (const row of adjustments) {
    const amount = BigInt(row.amount);
    (row.prior ? previous : current).accumulate(row, (totals) => {
      addMoney(totals.adjustments, row.currency, row.exponent, amount);
    });
  }

  const ids = new Set([...current.referrers.keys(), ...previous.referrers.keys()]);
  const p = schema.participant;
  const people = new Map<string, Referrer["participant"]>();
  // Avoid the PostgreSQL bind-parameter limit even for a large CSV.
  if (ids.size) {
    const rows = await tx.select({ id: p.id, name: p.name, externalId: p.externalId, email: p.email, kind: p.kind })
      .from(p).where(and(eq(p.projectId, projectId),
        sql`${p.id} in (select jsonb_array_elements_text(${JSON.stringify([...ids])}::jsonb))`));
    for (const row of rows) people.set(row.id, row);
  }
  const [flags] = await tx.execute<{ referrals: boolean; rewards: boolean }>(sql`with ${referrals}
    select exists(select from refs) as referrals, exists(select from ${schema.earnedReward}
      where project_id = ${projectId} ${programId ? sql`and program_id = ${programId}` : sql``}) as rewards`);
  // A bounded activity feed is for Home only, never a data source for metrics.
  const activity: Report["activity"] = [];
  if (!programId) {
    const recent = await tx.execute<{
      kind: Report["activity"][number]["kind"]; id: string; at: string; program: string;
      name: string; referee: string | null; amount: string | null; currency: string; exponent: number;
    }>(sql`with ${referrals}, latest as (
      (select 'referral' as kind, id, binding_occurred_at as at, program_id as program,
        referrer_participant_id as who, referee_participant_id as other, null::text as amount,
        null::text as currency, null::int as exponent from refs order by 3 desc, 2 limit 12)
      union all
      (select 'purchase', p.id, p.paid_at, r.program_id, p.participant_id, null,
        p.paid_amount_minor::text, p.currency, p.currency_exponent from ${schema.purchase} p
        join refs r on r.project_id = p.project_id and r.referee_participant_id = p.participant_id
        order by 3 desc, 2 limit 12)
      union all
      (select case when v.id is null then 'reward' else 'void' end, e.id, coalesce(v.created_at, e.created_at),
        e.program_id, e.beneficiary_participant_id, null, null, null, null from ${schema.earnedReward} e
        left join ${schema.rewardVoid} v on v.project_id = e.project_id and v.reward_id = e.id
        where e.project_id = ${projectId} order by 3 desc, 2 limit 12)
    ) select l.*, coalesce(p.name, p.external_id) as name, coalesce(o.name, o.external_id) as referee
      from latest l join ${p} p on p.project_id = ${projectId} and p.id = l.who
      left join ${p} o on o.project_id = p.project_id and o.id = l.other
      order by l.at desc, l.id limit 12`);
    for (const row of recent) activity.push({
      kind: row.kind, id: row.id, at: new Date(row.at), programId: row.program,
      name: row.name, referee: row.referee, money: row.amount === null ? null : {
        currency: row.currency, exponent: row.exponent, amount: BigInt(row.amount),
      },
    });
  }
  return {
    current: current.finish(people), previous: previous.finish(people), activity,
    hasReferrals: flags!.referrals, hasRewards: flags!.rewards,
  };
}
