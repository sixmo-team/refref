import { isDeepStrictEqual } from "node:util";
import { partnerSchema as p } from "@refref/coredb";
import { partnerRewardConfig, type ConsoleResponse, type PartnerRewardConfig } from "@refref/api-contracts/apps/v1";
import { frozenCommissionSchema, partnerCurrencySchema } from "@refref/api-contracts/v1";
import { decimalToMinor, utcNotAfter, type BuyerDiscount } from "@refref/types";
import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import { binaryCompare, fail, fingerprint, type Transaction } from "../service.js";
import { partnerEffectiveRules, partnerTermsFingerprint, type EffectiveRule } from "./membership.js";

type Program = typeof p.program.$inferSelect;
export type EconomicsDraft = Pick<ConsoleResponse<"partner.get">, "rewardConfig" | "currency" | "basis">;
export const periodOf = ({ startDate, endDate }: Pick<Program, "startDate" | "endDate">) => ({
  startDate: startDate?.toISOString() ?? null, endDate: endDate?.toISOString() ?? null,
});
export function settingsOf(value: unknown): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) fail("conflict", "Review the imported program settings.");
  return value as Record<string, unknown>;
}

export function admitsClassicEvents(
  program: Pick<Program, "mode" | "templateId" | "serverTracking" | "config">,
  config = settingsOf(program.config),
) {
  return program.mode === "classic" && !program.serverTracking && !config.serverTracking &&
    !settingsOf(config.rewardConfig).firstPaidOnly &&
    !(config.rewardConfig != null && program.templateId === "double-sided");
}

export function rulesEditable(program: Program) {
  const config = settingsOf(program.config);
  // Imported malformed rewards are readable, but can't authorize changes.
  const reward = config.rewardConfig;
  if (reward != null && (typeof reward !== "object" || Array.isArray(reward))) return false;
  return (program.status === "active" || program.status === "pending_setup") && admitsClassicEvents(program, config);
}

// Drizzle's Date projection truncates imported PostgreSQL instants to milliseconds.
export const utc = <T extends string | null = string | null>(field: SQLWrapper) =>
  sql<T>`to_char(${field} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const bounds = (row: Record<"approvedAt" | "startDate" | "endDate", SQLWrapper>) => ({
  approvedAt: utc(row.approvedAt), startDate: utc(row.startDate), endDate: utc(row.endDate),
});

type Period = ReturnType<typeof periodOf>;
export function inPeriod(instant: string, { startDate, endDate }: Period) {
  return (startDate === null || utcNotAfter(startDate, instant)) && (endDate === null || utcNotAfter(instant, endDate));
}

export function discountValid(instant: string, startDate: string | null, days: unknown) {
  return days === null || (startDate !== null && typeof days === "number" &&
    Number.isSafeInteger(days) && days > 0 && utcNotAfter(instant, startDate, days));
}

// Both the transfer ledger and a live purchase use the inclusive approved period.
export function withinWindow(accepted: string, review: Period & { approvedAt: string | null }, days: unknown) {
  return review.approvedAt !== null && utcNotAfter(review.approvedAt, accepted) &&
    inPeriod(accepted, review) && discountValid(accepted, review.startDate, days);
}

function draftOf(config: Record<string, unknown>): EconomicsDraft {
  const terms = config.rewardConfig;
  const rewardConfig = partnerRewardConfig.nullable().safeParse(terms ?? null).data ?? null;
  const proposed = settingsOf(config.serverProposal);
  const currency = partnerCurrencySchema.safeParse(proposed.currency ?? rewardConfig?.referrer?.currency ?? rewardConfig?.referee?.currency).data ?? null;
  const basis = proposed.basis === "base_amount" || proposed.basis === "payable_amount"
    ? proposed.basis : rewardConfig?.referrer?.basis ?? null;
  return { rewardConfig, currency, basis };
}

/** Frozen V1 has a reward-only digest. The second digest covers the exact
 * revision being reviewed, including disabled rows and explicit exclusions. */
export function reviewOf(row: Program, rules: readonly (typeof p.rule.$inferSelect)[]) {
  const config = settingsOf(row.config);
  const { rewardConfig, currency, basis } = draftOf(config);
  const period = periodOf(row);
  const termsFingerprint = fingerprint(config.rewardConfig ?? null);
  const reviewFingerprint = fingerprint({ programId: row.id, projectId: row.projectId, version: row.version,
    revision: row.revision, templateId: row.templateId, mode: row.mode, termsFingerprint, period, currency, basis,
    rules: rules.map(({ id, type, origin, priority, isActive, config }) => ({ id, type, origin, priority, isActive, config })),
  });
  return { rewardConfig, period, termsFingerprint, reviewFingerprint, currency, basis };
}

export function buyerDiscount(discount: PartnerRewardConfig["referee"]): BuyerDiscount {
  if (!discount) return { kind: "none" };
  const minPurchaseAmountMinor = discount.minPurchaseAmount === undefined ? null : decimalToMinor(String(discount.minPurchaseAmount));
  return discount.valueType === "percentage"
    ? { kind: "percent", percentDecimal: String(discount.value), minPurchaseAmountMinor }
    : { kind: "fixed", amountMinor: decimalToMinor(String(discount.value)), minPurchaseAmountMinor };
}

export function freezeEconomics(draft: EconomicsDraft, active: readonly EffectiveRule[]) {
  const economics = effectiveEconomics(draft, active);
  if (economics.commission.rules.some(({ config: { reward } }) => reward.amount <= 0 ||
    reward.validityDays !== undefined || reward.minPurchaseAmount !== undefined))
    fail("conflict", "New commissions require a positive rate without unsupported conditions.");
  return economics;
}

// F could approve zero cash and retain unused cash minimum/validity fields.
// Preserve the exact snapshot for an existing review; never apply them to pricing.
function effectiveEconomics({ rewardConfig: reward, currency, basis }: EconomicsDraft, active: readonly EffectiveRule[]) {
  if (!reward || !currency || (reward.referrer && (reward.referrer.currency !== currency || reward.referrer.basis !== basis)) ||
    (reward.referee && reward.referee.currency !== currency)) fail("conflict", "Review currency and basis.");
  const firstPaidOnly = reward.firstPaidOnly ?? false;
  // Match F (priority DESC, then id); never collapse a stack into a single rate.
  const rules = active.toSorted((a, b) => {
    if (a.priority === b.priority) return binaryCompare(a.id, b.id);
    if (a.priority === null) return -1;
    return b.priority === null ? 1 : b.priority - a.priority;
  });
  const parsed = frozenCommissionSchema.safeParse({ basis, rules: rules.map(({ id, priority, config }) =>
    ({ ruleId: id, priority: priority ?? 0, config })) });
  if (!parsed.success || (!parsed.data.rules.length && !reward.referee) ||
    parsed.data.rules.some(({ config }) => config.reward.currency !== currency ||
      (config.conditions?.firstPaidOnly ?? false) !== firstPaidOnly)) fail("conflict", "Incompatible commission rules or empty financial terms.");
  const commission = parsed.data;
  return { calculationVersion: 1 as const, currency, firstPaidOnly, buyerDiscount: buyerDiscount(reward.referee),
    validityDays: reward.referee?.validityDays ?? null, commission };
}

/** An editable program flag or a new publication alone cannot approve money. */
export async function matchingApproval(tx: Transaction, program: Program, digest: string) {
  if (!program.approvedBy || !program.approvedAt || !program.approvedEconomics) return false;
  const r = p.programReview;
  const [approval] = await tx.select({ version: r.version }).from(r)
    .innerJoin(p.program, and(eq(p.program.projectId, r.projectId), eq(p.program.id, r.programId), eq(p.program.version, r.version)))
    .where(and(eq(r.projectId, program.projectId), eq(r.programId, program.id), eq(r.version, program.version), eq(r.digest, digest),
      eq(r.approvedBy, program.approvedBy), sql`${r.approvedAt} = ${p.program.approvedAt}`,
      sql`${r.startDate} IS NOT DISTINCT FROM ${p.program.startDate} AND ${r.endDate} IS NOT DISTINCT FROM ${p.program.endDate}`,
      sql`${r.economics} = ${p.program.approvedEconomics}`));
  return !!approval;
}

export async function approvedEconomics(tx: Transaction, projectId: string, programId: string) {
  const [row] = await tx.select().from(p.program).where(and(eq(p.program.projectId, projectId), eq(p.program.id, programId))).for("share");
  if (!row) fail("conflict", "Active reviewed terms required.");
  return lockedEconomics(tx, row);
}

/** Resolve, checkout and key issuance already hold FOR SHARE on this program. */
export async function lockedEconomics(tx: Transaction, row: Program) {
  if (row.status !== "active" || row.mode !== "frozen" || !row.serverTracking)
    fail("conflict", "Active reviewed terms required.");
  const rules = await partnerEffectiveRules(tx, row.projectId, row.id);
  if (!await matchingApproval(tx, row, partnerTermsFingerprint(row, rules))) fail("conflict", "Approval no longer current.");
  const economics = effectiveEconomics(draftOf(settingsOf(row.config)), rules);
  if (!isDeepStrictEqual(economics, row.approvedEconomics)) fail("conflict", "Review the effective commissions.");
  return economics;
}
