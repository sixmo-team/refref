import { randomInt } from "node:crypto";
import type { partnerSchema as partner } from "@refref/coredb";
import { isBuiltInEventType, legacyRewardMinor } from "@refref/types";

type RuleRow = typeof partner.rule.$inferSelect;
type RuleConfig = {
  schemaVersion: 1;
  trigger: { event: string };
  participantType: "referrer" | "referee";
  conditions?: { firstPaidOnly: boolean };
  reward: {
    type: "cash" | "discount";
    amount: number;
    unit?: "fixed" | "percent";
    currency?: string;
    minPurchaseAmount?: number;
    validityDays?: number;
  };
};

// Writer input. Historical rows additionally have nullable priority and activation.
export type ClassicRule = {
  name: string;
  description?: string;
  type: string;
  priority: number;
  isActive: boolean;
  config: RuleConfig;
};

/** Server-resolved facts, not a wire DTO. programId is the event's program,
 * never inferred here from a referral. receivedAt is the server receipt time. */
export type ClassicRuleInput = Pick<typeof partner.event.$inferSelect,
  "projectId" | "programId" | "participantId" | "profile" | "transport" | "metadata"> & {
  receivedAt: Date;
  referrerId: string | null;
  policy: Pick<typeof partner.projectPolicy.$inferSelect, "projectId" | "customDefinitionIds">;
  definition: Pick<typeof partner.eventDefinition.$inferSelect, "id" | "type" | "name">;
  program: Pick<typeof partner.program.$inferSelect, "id" | "projectId" | "revision" | "status" |
    "mode" | "templateId" | "serverTracking" | "config" | "startDate" | "endDate"> | null;
  rules: readonly Pick<RuleRow, "projectId" | "programId" | "id" | "type" | "origin" |
    "priority" | "isActive" | "config">[];
};

type RewardMetadata = {
  schemaVersion: 1;
  notes: string;
  couponCode?: string;
  validUntil?: string;
  minPurchaseAmount?: number;
};

type RuleIdentity = Readonly<Pick<RuleRow, "type" | "origin" | "priority"> & { ruleId: string }>;
export type EffectiveRule = RuleIdentity & {
  readonly config: Readonly<{
    schemaVersion: 1;
    trigger: Readonly<RuleConfig["trigger"]>;
    participantType: RuleConfig["participantType"];
    conditions?: Readonly<RuleConfig["conditions"]>;
    reward: Readonly<RuleConfig["reward"]>;
  }>;
};
type Decision =
  | (RuleIdentity & { readonly skipReason: "inactive" | "event_mismatch" })
  | (EffectiveRule & { readonly participantId: string | null;
      readonly skipReason: "first_paid_only" | "missing_referee" | "missing_referrer" })
  | (EffectiveRule & { readonly skipReason: null; readonly participantId: string;
      readonly metadata: Readonly<RewardMetadata> });

export type ClassicRuleSnapshot = Readonly<{
  schemaVersion: 1;
  revision: number | null;
  projectId: string;
  programId: string | null;
  definitionId: string;
  eventType: string;
  transport: "api" | "web";
  participantId: string | null;
  referrerId: string | null;
  orderAmount: number | null;
  rules: readonly Decision[];
}>;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function admitEvent(input: ClassicRuleInput) {
  const { projectId, policy, definition, transport, profile, metadata, participantId, referrerId } = input;
  if (policy.projectId !== projectId || !definition.id || !definition.type ||
    (transport !== "api" && transport !== "web") ||
    (profile !== "partner" && !(profile === "direct" && transport === "api")) ||
    (!isBuiltInEventType(definition.type) &&
      (transport !== "web" || !policy.customDefinitionIds.includes(definition.id))))
    throw new Error("Classic event definition not admitted");
  if ((participantId !== null && participantId === referrerId) ||
    (definition.type === "signup" && transport === "api" && !participantId))
    throw new Error("Invalid classic participants");
  if (metadata !== null && (!object(metadata) || metadata.schemaVersion !== 1 ||
    "orderAmountMinor" in metadata || "referralSnapshot" in metadata))
    throw new Error("Expected classic event metadata");
  const amount = metadata?.orderAmount;
  if (amount !== undefined && !finite(amount)) throw new Error("Invalid classic order amount");
  if (definition.type === "purchase" && (typeof metadata?.orderId !== "string" || !metadata.orderId.trim() ||
    (transport === "api" && (amount === undefined || amount <= 0))))
    throw new Error("Invalid classic purchase");
  return { orderAmount: amount ?? null, transport };
}

function admitProgram({ program, projectId, programId, receivedAt, rules }: ClassicRuleInput) {
  if (program === null) {
    if (programId !== null || rules.length) throw new Error("Missing classic program");
    return null;
  }
  const config = program.config;
  if (config !== null && !object(config)) throw new Error("Invalid classic program config");
  const rewards = config?.rewardConfig;
  if (program.projectId !== projectId || program.id !== programId || program.mode !== "classic" ||
    program.status !== "active" || program.serverTracking || config?.serverTracking ||
    (rewards != null && (!object(rewards) || rewards.firstPaidOnly || program.templateId === "double-sided")) ||
    !Number.isFinite(receivedAt.getTime()) || (program.startDate && receivedAt < program.startDate) ||
    (program.endDate && receivedAt > program.endDate))
    throw new Error("Program does not admit new classic events");
  return program.revision;
}

// Only the documented V1 fields affect a reward. In particular, P09 must
// reconcile an old B `percentage` into `fixed`; it is not a new `percent`.
function validateConfig(config: Record<string, unknown>): asserts config is RuleConfig {
  if (!object(config.trigger) || typeof config.trigger.event !== "string") throw new Error("Invalid classic trigger");
  const { reward, conditions, participantType } = config;
  if (config.schemaVersion !== 1 || (participantType !== "referrer" && participantType !== "referee") ||
    (conditions !== undefined && (!object(conditions) || typeof conditions.firstPaidOnly !== "boolean" ||
      Object.keys(conditions).length !== 1)) || !object(reward))
    throw new Error("Invalid classic rule");
  const { type, amount, unit, currency, minPurchaseAmount, validityDays } = reward;
  if ((type !== "cash" && type !== "discount") || !finite(amount) ||
    (unit !== undefined && unit !== "fixed" && unit !== "percent") ||
    (currency !== undefined && typeof currency !== "string") ||
    (minPurchaseAmount !== undefined && !finite(minPurchaseAmount)) ||
    (validityDays !== undefined && (!finite(validityDays) || !Number.isSafeInteger(validityDays) || validityDays <= 0)))
    throw new Error("Invalid classic reward");
}

function snapshotConfig(config: Record<string, unknown>, event: string): EffectiveRule["config"] {
  validateConfig(config);
  const { participantType, conditions, reward } = config;
  const { type, amount, unit, currency, minPurchaseAmount, validityDays } = reward;
  const terms: RuleConfig["reward"] = { type, amount };
  if (unit !== undefined) terms.unit = unit;
  if (currency !== undefined) terms.currency = currency;
  if (minPurchaseAmount !== undefined) terms.minPurchaseAmount = minPurchaseAmount;
  if (validityDays !== undefined) terms.validityDays = validityDays;
  return Object.freeze({
    schemaVersion: 1, trigger: Object.freeze({ event }), participantType,
    ...(conditions && { conditions: Object.freeze({ firstPaidOnly: conditions.firstPaidOnly === true }) }),
    reward: Object.freeze(terms),
  });
}

function skipReason(config: EffectiveRule["config"], recipient: string | null) {
  if (config.conditions?.firstPaidOnly) return "first_paid_only";
  if (!recipient) return config.participantType === "referrer" ? "missing_referrer" : "missing_referee";
  return null;
}

function decision(input: ClassicRuleInput, row: ClassicRuleInput["rules"][number]): Decision {
  const { definition, referrerId, participantId, transport, receivedAt } = input;
  const { id: ruleId, type, priority, origin, config } = row;
  const identity = { ruleId, type, priority, origin };
  if (row.isActive !== true) return { ...identity, skipReason: "inactive" };
  if (!object(config) || !object(config.trigger) || typeof config.trigger.event !== "string")
    throw new Error("Invalid classic trigger");
  if (config.trigger.event !== definition.type) return { ...identity, skipReason: "event_mismatch" };
  if (origin === "unresolved") throw new Error("Unreconciled classic rule");
  const terms = snapshotConfig(config, definition.type);
  const recipient = terms.participantType === "referrer" ? referrerId : participantId;
  const reason = skipReason(terms, recipient);
  if (reason) return { ...identity, config: terms, participantId: recipient, skipReason: reason };
  const metadata: RewardMetadata = { schemaVersion: 1, notes: `Generated from ${definition.name} event` };
  if (transport === "web" && terms.reward.type === "discount") {
    const expiry = new Date(receivedAt);
    expiry.setUTCDate(expiry.getUTCDate() + 30);
    metadata.couponCode = `REF-${randomInt(36 ** 6).toString(36).padStart(6, "0").toUpperCase()}`;
    metadata.validUntil = expiry.toISOString();
    if (terms.reward.unit === "percent") metadata.minPurchaseAmount = 50;
  }
  return { ...identity, config: terms, participantId: recipient!, skipReason: null, metadata: Object.freeze(metadata) };
}

/** Capture once under the program lock, including web coupon identity. No
 * monetary computation until the accepted event is processed under its lock. */
export function snapshotClassicRules(input: ClassicRuleInput): ClassicRuleSnapshot {
  const { orderAmount, transport } = admitEvent(input);
  const revision = admitProgram(input);
  const seen = new Set<string>();
  const rules = input.rules.map(row => {
    if (row.projectId !== input.projectId || row.programId !== input.programId || !row.id || seen.has(row.id))
      throw new Error("Invalid classic rule scope or duplicate ID");
    seen.add(row.id);
    return Object.freeze(decision(input, row));
  });
  // Preserve PostgreSQL DESC's legacy NULLS FIRST, then break ties by ID.
  rules.sort((a, b) => a.priority === b.priority ? (a.ruleId < b.ruleId ? -1 : 1)
    : a.priority === null ? -1 : b.priority === null ? 1 : b.priority - a.priority);
  return Object.freeze({
    schemaVersion: 1 as const, revision, projectId: input.projectId, programId: input.programId,
    definitionId: input.definition.id, eventType: input.definition.type, transport,
    participantId: input.participantId, referrerId: input.referrerId, orderAmount, rules: Object.freeze(rules),
  });
}

/** Only a proven, immutable V1 snapshot. Return the complete batch or throw;
 * neither a zero result nor an unsupported purchase currency drops a reward. */
export function evaluateClassicRules(snapshot: ClassicRuleSnapshot) {
  const { schemaVersion, revision, programId, orderAmount, transport, rules } = snapshot;
  if (schemaVersion !== 1 || (transport !== "api" && transport !== "web") ||
    (orderAmount !== null && !finite(orderAmount)) || !Array.isArray(rules) ||
    (transport === "api" && snapshot.eventType === "purchase" && (orderAmount === null || orderAmount <= 0)) ||
    (snapshot.participantId !== null && snapshot.participantId === snapshot.referrerId) ||
    (programId === null ? revision !== null || rules.length !== 0 :
      !programId || revision === null || !Number.isInteger(revision) || revision < 1))
    throw new Error("Unproven classic snapshot");
  const rows = [];
  const seen = new Set<string>();
  for (const rule of snapshot.rules) {
    if (!rule.ruleId || seen.has(rule.ruleId)) throw new Error("Invalid saved rule identity");
    seen.add(rule.ruleId);
    if (rule.skipReason === "inactive" || rule.skipReason === "event_mismatch") continue;
    if (!("config" in rule) || !object(rule.config)) throw new Error("Missing classic rule terms");
    validateConfig(rule.config);
    const recipient = rule.config.participantType === "referrer" ? snapshot.referrerId : snapshot.participantId;
    if (rule.config.trigger.event !== snapshot.eventType || recipient !== rule.participantId ||
      rule.skipReason !== skipReason(rule.config, recipient))
      throw new Error("Inconsistent classic reward decision");
    if (rule.skipReason !== null) continue;
    if (!("metadata" in rule) || !object(rule.metadata) || rule.metadata.schemaVersion !== 1 ||
      typeof rule.metadata.notes !== "string") throw new Error("Missing classic reward metadata");
    const { type, amount, unit, currency } = rule.config.reward;
    const base = unit === "percent" ? orderAmount || (transport === "api" ? 0 : undefined) : undefined;
    rows.push({
      ruleId: rule.ruleId, participantId: rule.participantId, type, metadata: rule.metadata,
      amountMinor: BigInt(legacyRewardMinor(amount, base)),
      currency: currency === "EUR" || currency === "GBP" || currency === "RUB" ? currency : "USD",
      initialStatus: type === "cash" ? "pending_disbursal" : "approved",
    } as const);
  }
  return rows;
}
