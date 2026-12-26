import { z } from "zod";
import { referralInstantSchema as instant } from "@refref/types";
import { type ConsoleContract, count, id, consoleDateSchema } from "./common";
import { participantKindSchema } from "../../v1/participants";

// SUM(bigint) is numeric in PostgreSQL. Do not apply a single payment's
// int64 ceiling to a total, or convert the wire value through a double.
export const aggregateInteger = z.codec(z.string().regex(/^-?(0|[1-9]\d*)$/), z.bigint(), {
  decode: (value) => BigInt(value),
  encode: (value) => String(value),
});
export const aggregateMoney = z.object({
  currency: z.string(), exponent: count, amount: aggregateInteger,
});
export const person = z.object({
  id, kind: participantKindSchema, name: z.string().nullable(),
  externalId: z.string(), email: z.string().nullable(),
});
const amounts = z.array(aggregateMoney);
const totals = z.object({
  signups: count, paid: count, known: count, repeatBuyers: count, rewarded: count,
  purchases: count, revenue: amounts, rewardCount: count, rewards: amounts,
  referralRewards: amounts, adjustments: amounts,
  custom: z.array(z.object({ id, name: z.string(), quantity: aggregateInteger })),
});
const period = totals.extend({
  // Sparse indexes relative to local midnight at the beginning of each range.
  series: z.array(totals.extend({ index: count })),
  byProgram: z.array(totals.extend({
    id, beneficiaries: count,
    series: z.array(z.object({ index: count, signups: count, rewardCount: count })),
    byRule: z.array(z.object({ id, count, value: amounts })),
  })),
  byReferrer: z.array(totals.extend({ id, participant: person })),
});

const periodRequest = z.strictObject({
  programId: id.optional(),
  start: z.union([instant, z.literal("all")]),
  end: instant,
  previousStart: instant.optional(),
  previousEnd: instant.optional(),
  grain: z.enum(["day", "week"]),
  timeZone: z.string().max(100).regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/).refine((timeZone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone });
      return true;
    } catch {
      return false;
    }
  }),
}).refine(({ start, end, previousStart, previousEnd, programId, grain }) => {
  // The program overview's All option is totals only, never an unbounded series.
  if (start === "all")
    return !!programId && grain === "day" && !previousStart && !previousEnd;
  if (!previousStart || !previousEnd) return false;
  const span = Date.parse(end) - Date.parse(start);
  const prior = Date.parse(previousEnd) - Date.parse(previousStart);
  const max = 366 * 86400000;
  return span > 0 && span <= max && prior > 0 && prior <= max &&
    Date.parse(previousEnd) <= Date.parse(start);
}, "Give two non-overlapping calendar periods or one program's all-time total.");

export const analyticsContracts = {
  "analytics.period": {
    request: periodRequest,
    response: z.object({
      current: period, previous: period,
      hasReferrals: z.boolean(), hasRewards: z.boolean(),
      activity: z.array(z.object({
        id, at: consoleDateSchema, programId: id, name: z.string(),
        kind: z.enum(["referral", "purchase", "reward", "void"]),
        referee: z.string().nullable(), money: aggregateMoney.nullable(),
      })),
    }),
  },
  "analytics.summary": {
    request: z.strictObject({ programId: id }),
    // A voided Reward is not counted.
    response: z.object({
      enrollments: count,
      referrals: count,
      earnedRewards: count,
      // Custom rewards by unit; units never add up.
      customTotals: z.array(
        z.object({
          customUnitId: id,
          unitKey: z.string(),
          name: z.string(),
          namePlural: z.string(),
          rewardCount: count,
          earnedQuantity: count,
          fulfilledQuantity: count,
          pendingQuantity: count,
          voidedQuantity: count,
        }),
      ),
    }),
  },
} satisfies Record<string, ConsoleContract>;
