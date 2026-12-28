import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { consoleContracts } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p } from "@refref/coredb";
import { isBuiltInEventType, legacyRewardMinor } from "@refref/types";
import { and, eq, inArray, sql } from "drizzle-orm";
import { fail, type Transaction } from "../service.js";
import { admin, project, readProgram, scope } from "./admission.js";
import { rulesEditable } from "./program-policy.js";
import type { ClassicRule } from "./rules.js";

const rules = p.rule;
type Program = typeof p.program.$inferSelect;
type Change = { projectId: string; programId: string; revision: number };

async function lock(tx: Transaction, { projectId, programId, revision }: Change) {
  const row = await readProgram(tx, projectId, programId, "update");
  if (row.revision !== revision) fail("conflict", "Reload the current program before editing rules.");
  if (!rulesEditable(row))
    fail("forbidden", "Only classic programs accept direct rule changes.");
  return row;
}

// A direct edit makes a template custom. Its old rate must not carry over
// into the next economic review as a second, possibly different currency.
function detachesCash(rule: Pick<typeof rules.$inferSelect, "origin" | "type" | "isActive">) {
  return rule.isActive === true && rule.origin === "template" && rule.type === "referrer_purchase_reward";
}

// Only active rule identity, order and terms are in the published snapshot.
async function save(tx: Transaction, row: Program, economic: boolean, detachCash = false) {
  const revision = row.revision + 1;
  const version = economic ? row.version + 1 : row.version;
  await tx.update(p.program).set({ revision, version, updatedAt: sql`clock_timestamp()`,
    ...(economic && { approvedEconomics: null, approvedBy: null, approvedAt: null }),
    ...(detachCash && { config: sql`${p.program.config} #- '{rewardConfig,referrer}'` }),
  }).where(scope(row.projectId, row.id));
  return { programId: row.id, revision, version };
}

async function admit(tx: Transaction, projectId: string, { reward, trigger }: ClassicRule["config"], active: boolean) {
  if (active && reward.type === "cash" && (reward.minPurchaseAmount !== undefined || reward.validityDays !== undefined))
    fail("invalid", "Classic cash cannot enforce a minimum purchase or expiry.");
  if (active && reward.unit !== "percent") {
    try { legacyRewardMinor(reward.amount); }
    catch (error) {
      if (error instanceof RangeError) fail("invalid", "Classic reward exceeds the supported amount.");
      throw error;
    }
  }
  if (isBuiltInEventType(trigger.event)) return;
  const { eventDefinition: d, projectPolicy: policy } = p;
  const [allowed] = await tx.select({ id: d.id }).from(d)
    .innerJoin(policy, sql`${d.id} = ANY(${policy.customDefinitionIds})`)
    .where(and(eq(policy.projectId, projectId), eq(d.type, trigger.event)));
  if (!allowed) fail("invalid", "Choose an event available to this project.");
}

export const createPartnerRule = admin(consoleContracts["partner.ruleCreate"].request.extend(project),
  async (tx, input) => {
    const row = await lock(tx, input);
    const { projectId, programId, name, description, type, config, priority, isActive } = input;
    await admit(tx, projectId, config, isActive);
    const id = randomUUID();
    await tx.insert(rules).values({ id, projectId, programId, name, description, type, config, priority, isActive, origin: "custom" });
    return { ...await save(tx, row, isActive), id, isActive };
  });

async function edit(tx: Transaction, input: Change & { id: string }, change: Partial<ClassicRule> | "toggle") {
  const row = await lock(tx, input);
  const { projectId, programId, id } = input;
  const target = and(eq(rules.projectId, projectId), eq(rules.programId, programId), eq(rules.id, id));
  const [before] = await tx.select().from(rules).where(target).for("update");
  if (!before) fail("not_found", "Rule not found.");
  if (before.origin === "unresolved") fail("conflict", "Reconcile the imported rule before editing it.");
  const patch: Partial<ClassicRule> = change === "toggle" ? { isActive: !before.isActive } : change;
  const isActive = patch.isActive ?? before.isActive;
  const configChanged = patch.config !== undefined && !isDeepStrictEqual(before.config, patch.config);
  const termsChanged = configChanged || isActive !== before.isActive || (patch.type ?? before.type) !== before.type ||
    (patch.priority ?? before.priority) !== before.priority;
  if (!termsChanged && (patch.name ?? before.name) === before.name && (patch.description ?? before.description) === before.description)
    return { programId, revision: row.revision, version: row.version, id, isActive };
  if (configChanged || (isActive && !before.isActive)) {
    const config = patch.config ?? consoleContracts["partner.ruleCreate"].request.shape.config.safeParse(before.config).data;
    if (!config) fail("conflict", "Review the imported rule before activating it.");
    await admit(tx, projectId, config, isActive === true);
  }
  await tx.update(rules).set({ ...patch, origin: "custom", updatedAt: sql`clock_timestamp()` }).where(target);
  const economic = (before.isActive === true || isActive === true) && (termsChanged || before.origin === "template");
  return { ...await save(tx, row, economic, detachesCash(before)), id, isActive };
}

export const updatePartnerRule = admin(consoleContracts["partner.ruleUpdate"].request.extend(project),
  (tx, { projectId, programId, revision, id, ...patch }) => {
    if (!Object.values(patch).some((value: unknown) => value !== undefined)) fail("invalid", "Specify a rule change.");
    return edit(tx, { projectId, programId, revision, id }, patch);
  });
export const togglePartnerRule = admin(consoleContracts["partner.ruleToggle"].request.extend(project),
  (tx, input) => edit(tx, input, "toggle"));
export const removePartnerRule = admin(consoleContracts["partner.ruleRemove"].request.extend(project),
  (tx, input) => edit(tx, input, { isActive: false }));

export const reorderPartnerRules = admin(consoleContracts["partner.ruleReorder"].request.extend(project),
  async (tx, input) => {
    const row = await lock(tx, input);
    const { projectId, programId, ruleOrders } = input;
    const target = and(eq(rules.projectId, projectId), eq(rules.programId, programId));
    const priorities = new Map(ruleOrders.map(({ ruleId, priority }) => [ruleId, priority]));
    const selected = await tx.select({ id: rules.id, priority: rules.priority, origin: rules.origin, type: rules.type, isActive: rules.isActive })
      .from(rules).where(and(target, inArray(rules.id, [...priorities.keys()]))).for("update");
    if (selected.length !== ruleOrders.length) fail("not_found", "Rule not found.");
    if (selected.some(r => r.origin === "unresolved")) fail("conflict", "Reconcile the imported rules before reordering.");
    const changed = selected.filter(r => r.priority !== priorities.get(r.id));
    if (!changed.length) return { programId, revision: row.revision, version: row.version, ruleOrders };
    await tx.execute(sql`UPDATE ${rules} SET priority = requested.priority, origin = 'custom', updated_at = clock_timestamp()
      FROM jsonb_to_recordset(${JSON.stringify(ruleOrders)}::jsonb) AS requested("ruleId" text, priority integer)
      WHERE ${target} AND ${rules.id} = requested."ruleId" AND ${rules.priority} IS DISTINCT FROM requested.priority`);
    return { ...await save(tx, row, changed.some(r => r.isActive), changed.some(detachesCash)), ruleOrders };
  });
