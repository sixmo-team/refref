import { isDeepStrictEqual } from "node:util";
import type { partnerSchema as partner } from "@refref/coredb";
import { decimalToMinor, percentOfMinor } from "@refref/types";
import type { ClassicRule } from "./rules.js";

type Program = Pick<typeof partner.program.$inferSelect,
  "id" | "projectId" | "revision" | "templateId" | "mode" | "status" | "serverTracking">;
type Rule = Pick<typeof partner.rule.$inferSelect,
  "id" | "programId" | "projectId" | "type" | "origin" | "isActive" | "config">;
type Reward = ClassicRule["config"]["reward"];
type Currency = "USD" | "EUR" | "GBP" | "RUB";
type TemplateChange = {
  revision: number;
  cash?: { valueType: "fixed" | "percentage"; value: number; currency: Currency } | null;
  signupDiscount?: Reward | null;
  serverTracking?: boolean;
  currency?: Currency;
  firstPaidOnly?: boolean;
  stackIds?: readonly string[];
  excludedIds?: readonly string[];
};

const purchase = "referrer_purchase_reward";
const signup = "referee_signup_discount";

function checkAmount(unit: string | undefined, amount: number) {
  if (!(amount > 0)) throw new RangeError("Invalid template amount");
  if (unit === "fixed") decimalToMinor(String(amount));
  else if (unit === "percent") percentOfMinor(0, String(amount));
  else throw new RangeError("Invalid template unit");
}

function confirm(expected: string[], supplied: readonly string[] = [], name: string) {
  if (!supplied.length && !expected.length) return;
  const ids = new Set(supplied);
  if (ids.size !== supplied.length || ids.size !== expected.length || expected.some(id => !ids.has(id)))
    throw new Error(`Review exact ${name} IDs`);
}

/** A diff against the complete locked program, never a filter by rule type alone.
 * Callers supply parsed changes and the target policy; this does not approve it. */
export function templateChanges(program: Program, rules: readonly Rule[], input: TemplateChange) {
  if (program.revision !== input.revision) throw new Error("Stale program revision");
  if (program.status === "archived") throw new Error("Program archived");
  if (program.templateId !== "single-sided" && program.templateId !== "double-sided")
    throw new Error("Unknown template");
  const server = input.serverTracking === true;
  if (!server && (program.serverTracking || program.mode !== "classic" || program.templateId === "double-sided" || input.firstPaidOnly))
    throw new Error("Explicit server review required");
  if (server && input.signupDiscount !== undefined) throw new Error("Signup discounts are classic only");

  const retire: string[] = [];
  const create: (ClassicRule & { origin: "template" })[] = [];
  const templates = new Map<string, Rule>();
  for (const row of rules) {
    if (row.projectId !== program.projectId || row.programId !== program.id) throw new Error("Invalid rule scope");
    if (!row.isActive) continue;
    if (row.origin === "unresolved" || (row.origin === "template" && templates.has(row.type)))
      throw new Error("Template reconciliation required");
    if (row.origin === "template") templates.set(row.type, row);
  }
  function replace(type: typeof purchase | typeof signup, reward: Reward | null) {
    const before = templates.get(type);
    const cash = type === purchase;
    if (reward) {
      checkAmount(reward.unit, reward.amount);
      if (reward.type !== (cash ? "cash" : "discount")) throw new Error("Wrong template reward side");
      if (reward.minPurchaseAmount !== undefined) decimalToMinor(String(reward.minPurchaseAmount));
      if (reward.validityDays !== undefined && (!Number.isSafeInteger(reward.validityDays) || reward.validityDays < 1))
        throw new Error("Invalid coupon validity");
      const config: ClassicRule["config"] = {
        schemaVersion: 1, trigger: { event: cash ? "purchase" : "signup" },
        participantType: cash ? "referrer" : "referee", reward,
        ...(cash && input.firstPaidOnly ? { conditions: { firstPaidOnly: true } } : {}),
      };
      if (before && isDeepStrictEqual(before.config, config)) return;
      if (cash && before && !input.firstPaidOnly && isDeepStrictEqual(before.config,
        { ...config, conditions: { firstPaidOnly: false } })) return;
      create.push({ name: cash ? "Referrer Cash Reward" : "Referee Discount", type,
        origin: "template", priority: cash ? 100 : 90, isActive: true, config });
    }
    if (before) retire.push(before.id);
  }
  const { cash, signupDiscount } = input;
  if (cash !== undefined) replace(purchase, cash && { type: "cash", amount: cash.value,
    unit: cash.valueType === "percentage" ? "percent" : "fixed", currency: cash.currency });
  if (signupDiscount !== undefined) replace(signup, signupDiscount);

  const stack: string[] = [];
  const exclusions: string[] = [];
  function inspect(config: ClassicRule["config"], row?: Rule) {
    const { reward, trigger, participantType, conditions } = config;
    if (row?.origin === "custom" && create.some(next => next.config.trigger.event === trigger.event &&
      next.config.participantType === participantType && next.config.reward.type === reward.type)) stack.push(row.id);
    if (!server) return;
    if (reward.type !== "cash" || trigger.event !== "purchase" || participantType !== "referrer") {
      if (row) exclusions.push(row.id);
      return;
    }
    if (!input.currency ||
      reward.currency !== input.currency || !["percent", "fixed"].includes(reward.unit ?? "") ||
      (conditions?.firstPaidOnly ?? false) !== (input.firstPaidOnly ?? false) ||
      reward.minPurchaseAmount !== undefined || reward.validityDays !== undefined)
      throw new Error("Incompatible commission; edit classic rules before conversion");
    checkAmount(reward.unit, reward.amount);
  }
  for (const row of rules) if (row.isActive && !retire.includes(row.id)) inspect(row.config as ClassicRule["config"], row);
  for (const row of create) inspect(row.config);
  confirm(stack, input.stackIds, "stack");
  confirm(exclusions, input.excludedIds, "exclusions");
  retire.push(...exclusions);
  return { retire, create };
}
