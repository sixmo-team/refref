import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, createWorkspaceProject, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import {
  createPartnerProgram, createPartnerRule, getPartnerProgram, removePartnerRule, reorderPartnerRules,
  createPartnerEvent, enrollPartnerReferrer, resolveReferralCode, reviewEconomics,
  savePartnerProgram, togglePartnerRule, updatePartnerRule,
} from "../src/index.js";
import type { ReferralError } from "../src/service.js";
import { hold, lockWaiters, waitingFor } from "./helpers.js";

let close: (() => Promise<void>) | undefined, world: TenantWorld, db: DBType;
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  const client = await migratedDatabase(cluster, "rule_writers");
  world = await createTenantWorld(client);
  db = drizzle(client, { schema });
  await db.insert(p.eventDefinition).values({ id: "trial-id", type: "Trial", name: "Trial started" });
  for (const project of [world.p1, world.p2]) await db.insert(p.projectPolicy).values({
    projectId: project.sandboxProjectId, ingress: "partner", customerKind: "individual",
    customDefinitionIds: project === world.p2 ? ["trial-id"] : [],
  });
}, 60_000);
afterAll(async () => { await close?.(); });
const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
const result = (op: Effect.Effect<unknown, ReferralError, Database>) =>
  run(op.pipe(Effect.match({ onFailure: e => e.code, onSuccess: () => "success" })));
const actor = () => ({ id: world.users.ownerA.userId, kind: "user" as const, workspaceId: world.workspaceA });
const bonus = {
  name: "Welcome", type: "welcome_bonus", priority: 10, isActive: true,
  config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee",
    reward: { type: "cash", amount: 5, unit: "fixed", currency: "USD" } },
} as const;
const cash = { valueType: "fixed", value: 10, currency: "USD" } as const;

it("scopedRuleWriters: legacy NULL activation in an unavailable template invalidates approval, not history", async () => {
  const who = actor();
  const scope = { projectId: world.p2.sandboxProjectId, programId: "imported" };
  const id = "legacy";
  const approval = { approvedEconomics: { currency: "USD" }, approvedBy: who.id, approvedAt: new Date("2024-01-02T00:00:00Z") };
  await db.insert(p.program).values({ ...approval, id: scope.programId, projectId: scope.projectId,
    name: "Imported", templateId: "legacy-only", status: "active", mode: "classic" });
  await db.insert(p.rule).values({ ...scope, ...bonus, id, origin: "custom", isActive: null, priority: null });
  const program = async () => (await db.select().from(p.program).where(eq(p.program.id, scope.programId)))[0]!;
  const rule = async () => (await db.select().from(p.rule).where(eq(p.rule.id, id)))[0]!;
  const edit = await run(updatePartnerRule(who, { ...scope, revision: 1, id, name: "Starter" }));
  expect(edit).toMatchObject({ revision: 2, version: 1, isActive: null });
  expect(await program()).toMatchObject(approval);
  const toggle = await run(togglePartnerRule(who, { ...scope, revision: 2, id }));
  expect(toggle).toMatchObject({ id, isActive: true, revision: 3, version: 2 });
  expect(await program()).toMatchObject({ approvedAt: null, approvedBy: null, approvedEconomics: null });
  const config = { ...bonus.config, trigger: { event: "purchase" }, participantType: "referrer" };
  await run(updatePartnerRule(who, { ...scope, revision: 3, id, config }));
  const before = await rule();
  expect(before).toMatchObject({ config, name: "Starter", priority: null });
  const remove = await run(removePartnerRule(who, { ...scope, revision: 4, id }));
  expect(remove).toMatchObject({ id, isActive: false, revision: 5, version: 4 });
  const removed = await rule();
  expect(removed.updatedAt).toBeInstanceOf(Date);
  expect(removed).toEqual({ ...before, updatedAt: removed.updatedAt, isActive: false });
  expect(await run(removePartnerRule(who, { ...scope, revision: 5, id }))).toEqual(remove);
});

it("only admitted triggers can be authored or reactivated; a stale grant does not prevent disabling", async () => {
  const who = actor();
  const config = { ...bonus.config, trigger: { event: "Trial" }, reward: { type: "discount", amount: -1.005 } };
  for (const project of [world.p1, world.p2]) {
    const scope = { projectId: project.sandboxProjectId, programId: project.key + "-trial" };
    await db.insert(p.program).values({ id: scope.programId, projectId: scope.projectId, name: "Trial",
      templateId: "historic-trial", mode: "classic", status: "active" });
    const create = (event: string) => createPartnerRule(who, { ...scope, revision: 1, ...bonus,
      config: { ...config, trigger: { event } } });
    expect(await result(create("trial"))).toBe("invalid");
    if (project === world.p2) {
      const created = await run(create("Trial"));
      expect((await db.select().from(p.rule).where(eq(p.rule.id, created.id)))[0]).toMatchObject({ config, origin: "custom" });
    } else {
      expect(await result(create("Trial"))).toBe("invalid");
      const id = "retired-grant";
      await db.insert(p.rule).values({ ...scope, ...bonus, config, id, origin: "custom" });
      await run(removePartnerRule(who, { ...scope, revision: 1, id }));
      expect(await result(togglePartnerRule(who, { ...scope, revision: 2, id }))).toBe("invalid");
    }
  }
});

it("explicitSideAndStack: an edited template becomes custom without silently stacking another payout", async () => {
  const who = actor();
  const projectId = world.p2.sandboxProjectId;
  const shell = await run(createPartnerProgram(who, { projectId, name: "Single", templateId: "single-sided" }));
  const scope = { projectId, programId: shell.programId };
  const saved = await run(savePartnerProgram(who, { ...scope, revision: shell.revision, cash }));
  const current = () => run(getPartnerProgram(who, scope));
  const initial = (await current()).rules[0]!;
  expect(initial.origin).toBe("template");
  const patch = { ...scope, revision: saved.revision, id: initial.id };
  const noop = await run(updatePartnerRule(who, { ...patch, name: initial.name }));
  expect(noop.revision).toBe(saved.revision);
  const config = { ...initial.config, reward: { ...initial.config.reward, amount: 7 } };
  const changed = await run(updatePartnerRule(who, { ...patch, config }));
  const save = { ...scope, revision: changed.revision, cash };
  expect(await result(savePartnerProgram(who, save))).toBe("conflict");
  expect((await current()).rules).toMatchObject([{ id: initial.id, config, origin: "custom", isActive: true }]);
  await run(savePartnerProgram(who, { ...save, stackIds: [initial.id] }));
  expect((await current()).rules.filter(r => r.isActive).map(r => r.origin).sort()).toEqual(["custom", "template"]);
});

it("converts a customized purchase rule in its own currency without reviving the old template rate", async () => {
  const who = actor();
  const projectId = world.p1.sandboxProjectId;
  const shell = await run(createPartnerProgram(who, { projectId, name: "Custom commission", templateId: "single-sided" }));
  const scope = { projectId, programId: shell.programId };
  const read = () => run(getPartnerProgram(who, scope));
  const saved = await run(savePartnerProgram(who, { ...scope, revision: shell.revision, cash }));
  const initial = (await read()).rules[0]!;
  const config = { ...initial.config, reward: { ...initial.config.reward, amount: 7, currency: "EUR" } };
  const changed = await run(updatePartnerRule(who, { ...scope, revision: saved.revision, id: initial.id, config }));
  expect((await read()).rewardConfig).not.toHaveProperty("referrer");
  await run(savePartnerProgram(who, { ...scope, revision: changed.revision, serverTracking: true,
    firstPaidOnly: false, currency: "EUR", basis: "payable_amount" }));
  expect(await read()).toMatchObject({ status: "pending_approval", currency: "EUR",
    rules: [{ id: initial.id, origin: "custom", isActive: true, config }] });
});

it("direct writes cannot bypass server settings or reconcile unknown provenance", async () => {
  const who = actor();
  const projectId = world.p1.sandboxProjectId;
  const cases = [
    { mode: "frozen" }, { mode: "offer" }, { serverTracking: true }, { config: { serverTracking: {} } },
    { config: { rewardConfig: { firstPaidOnly: true } } }, { templateId: "double-sided", config: { rewardConfig: {} } },
  ] as const;
  for (const [i, settings] of cases.entries()) {
    const programId = `blocked-${i}`;
    await db.insert(p.program).values({ id: programId, projectId, name: "Blocked", mode: "classic",
      status: "active", templateId: programId, ...settings });
    expect(await result(createPartnerRule(who, { projectId, programId, revision: 1, ...bonus }))).toBe("forbidden");
  }
  const programId = "legacy-stack";
  await db.insert(p.program).values({ id: programId, projectId, name: "Stack", mode: "classic",
    status: "active", templateId: programId });
  const scope = { projectId, programId };
  const id = "unresolved";
  await db.insert(p.rule).values({ ...scope, ...bonus, id, origin: "unresolved" });
  const input = { ...scope, revision: 1, id };
  expect(await result(updatePartnerRule(who, { ...input, type: "known" }))).toBe("conflict");
  expect(await result(removePartnerRule(who, input))).toBe("conflict");
  expect(await result(reorderPartnerRules(who, { ...scope, revision: 1, ruleOrders: [{ ruleId: id, priority: 1 }] }))).toBe("conflict");
  expect((await db.select().from(p.rule).where(eq(p.rule.id, id)))[0]).toMatchObject({ ...bonus, origin: "unresolved" });
});

const writers = {
  create: createPartnerRule, update: updatePartnerRule, toggle: togglePartnerRule,
  remove: removePartnerRule, reorder: reorderPartnerRules,
};
it.each(["create", "update", "toggle", "remove", "reorder"] as const)(
  "scopedRuleWriters: %s denies foreign writes and cannot race conversion", async (action) => {
    const { workspaceId, sandboxProjectId: projectId } = await createWorkspaceProject(db.$client, `race-${action}`);
    const who = { ...actor(), workspaceId };
    await db.insert(schema.workspaceMember).values({ userId: who.id, workspaceId, role: "admin" });
    await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
    const shell = await run(createPartnerProgram(who, { projectId, templateId: "single-sided", name: "Single" }));
    const scope = { projectId, programId: shell.programId };
    const { revision } = await run(savePartnerProgram(who, { ...scope, revision: shell.revision, cash }));
    const { rules } = await run(getPartnerProgram(who, scope));
    const id = rules[0]!.id;
    const fields = { create: bonus, update: { id, priority: 41 }, toggle: { id }, remove: { id },
      reorder: { ruleOrders: [{ ruleId: id, priority: 41 }] } }[action];
    const input = { ...scope, revision, ...fields };
    expect(await result(writers[action](actor(), input))).toBe("not_found");
    expect(await result(writers[action]({ ...who, id: world.users.memberA.userId }, input))).toBe("forbidden");
    const gate = hold(db, tx => tx.select().from(p.program).where(eq(p.program.id, scope.programId)).for("update"));
    const pid = await gate.pid;
    const conversion = run(savePartnerProgram(who, { ...scope, revision, serverTracking: true, firstPaidOnly: true,
      cash: { ...cash, value: 3 }, currency: "USD", basis: "payable_amount" }));
    let concurrent;
    try {
      await expect.poll(() => waitingFor(db, pid)).toHaveLength(1);
      concurrent = result(writers[action](who, input));
      await expect.poll(() => lockWaiters(db)).toBe(2);
    } finally { await gate.release(); }
    const staged = await conversion;
    expect(staged.status).toBe("pending_approval");
    expect(await concurrent).toBe("conflict");
    expect(await result(writers[action](who, { ...input, revision: staged.revision }))).toBe("forbidden");
    const after = (await run(getPartnerProgram(who, scope))).rules;
    expect(after.filter(r => !r.isActive)).toEqual([{ ...rules[0], isActive: false }]);
    expect(after.filter(r => r.isActive)).toMatchObject([{ origin: "template",
      config: { conditions: { firstPaidOnly: true }, reward: { amount: 3, currency: "USD" } } }]);
  },
);

it("creates only the first-only RUB purchase rule on Double and refuses a checkout discount on Single or affiliate", async () => {
  const { workspaceId, projectId } = await createWorkspaceProject(db.$client, "double-checkout");
  const who = { ...actor(), workspaceId };
  const terms = { projectId, serverTracking: true, firstPaidOnly: true, currency: "RUB", basis: "payable_amount",
    cash: { currency: "RUB", valueType: "percentage", value: 2.5 },
    discount: { currency: "RUB", valueType: "percentage", value: 50 } };
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: who.id, role: "admin" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const shell = await run(createPartnerProgram(who, { projectId, templateId: "double-sided", name: "Double" }));
  const scope = { projectId, programId: shell.programId };
  const saved = await run(savePartnerProgram(who, { ...terms, ...scope, revision: shell.revision }));
  const first = await run(getPartnerProgram(who, scope));
  expect(first.rules).toMatchObject([{ isActive: true, origin: "template", config: {
    trigger: { event: "purchase" }, participantType: "referrer", conditions: { firstPaidOnly: true },
    reward: { type: "cash", unit: "percent", amount: 2.5, currency: "RUB" },
  } }]);
  expect(await run(savePartnerProgram(who, { ...terms, ...scope, revision: saved.revision }))).toEqual(saved);
  expect((await run(getPartnerProgram(who, scope))).rules).toEqual(first.rules);
  const single = await run(createPartnerProgram(who, { projectId, templateId: "single-sided", name: "Single" }));
  expect(await result(savePartnerProgram(who, { ...terms, programId: single.programId, revision: single.revision }))).toBe("invalid");
  await db.insert(p.program).values({ id: "affiliate", projectId, name: "Old affiliate", templateId: "affiliate",
    mode: "classic", status: "active" });
  expect(await result(savePartnerProgram(who, { ...terms, programId: "affiliate", revision: 1 }))).toBe("invalid");
  for (const id of [single.programId, "affiliate"]) expect(await db.$count(p.rule, eq(p.rule.programId, id))).toBe(0);
});

it("retains welcome history, refuses unsafe custom purchases on save and review, and resolves a reviewed stack", async () => {
  const { workspaceId, projectId } = await createWorkspaceProject(db.$client, "welcome-stack");
  const who = { ...actor(), workspaceId };
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: who.id, role: "admin" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const shell = await run(createPartnerProgram(who, { projectId, templateId: "single-sided", name: "Single" }));
  const scope = { projectId, programId: shell.programId };
  const read = () => run(getPartnerProgram(who, scope));
  const welcome = await run(createPartnerRule(who, { ...scope, revision: shell.revision, ...bonus }));
  const saved = await run(savePartnerProgram(who, { ...scope, revision: welcome.revision, cash }));
  expect(await run(savePartnerProgram(who, { ...scope, revision: saved.revision, cash }))).toEqual(saved);
  expect((await read()).rules.filter(row => row.isActive && row.origin === "template")).toHaveLength(1);
  const participantId = "welcome-buyer";
  await db.insert(schema.participant).values({ id: participantId, projectId, kind: "individual", externalId: participantId,
    provenance: { principal: "system:seed", operation: "historical" } });
  const { eventId } = await run(createPartnerEvent(who, { ...scope, participantId, eventType: "signup", metadata: { schemaVersion: 1 } }));
  const posted = () => db.select().from(p.commission).where(eq(p.commission.eventId, eventId));
  const history = await posted();
  expect(history).toMatchObject([{ participantId, ruleId: welcome.id, amountMinor: 500n, currency: "USD", type: "cash" }]);
  const conversion = { ...scope, serverTracking: true, firstPaidOnly: true, currency: "RUB", basis: "payable_amount",
    cash: { ...cash, currency: "RUB", value: 1 } };
  // An unrelated active cash rule may not silently stop paying on conversion.
  expect(await result(savePartnerProgram(who, { ...conversion, revision: saved.revision }))).toBe("conflict");
  const retired = await run(removePartnerRule(who, { ...scope, revision: saved.revision, id: welcome.id }));
  const reward = { type: "cash", unit: "fixed", amount: 0.25, currency: "RUB" };
  const purchase = { schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer" };
  const config = { ...purchase, conditions: { firstPaidOnly: true }, reward };
  const custom = await run(createPartnerRule(who, { ...scope, revision: retired.revision, ...bonus,
    name: "Order bonus", type: "extra_purchase", config }));
  const change = async (value: object) => run(updatePartnerRule(who, { ...scope, revision: (await read()).revision, id: custom.id, config: value }));
  const save = (revision: number) => savePartnerProgram(who, { ...conversion, revision, stackIds: [custom.id] });
  const invalid = [{ ...purchase, reward }, { ...config, reward: { ...reward, amount: 0.001 } },
    { ...config, reward: { ...reward, amount: -1 } }, { ...config, reward: { ...reward, currency: "USD" } }];
  for (const bad of invalid) {
    await change(bad);
    const before = await read();
    expect(["invalid", "conflict"]).toContain(await result(save(before.revision)));
    expect(await read()).toEqual(before);
    expect(await posted()).toEqual(history);
  }
  const corrected = await change(config);
  await run(save(corrected.revision));
  async function approve() {
    const draft = await read();
    return reviewEconomics(who, { ...scope, version: draft.version, revision: draft.revision,
      reviewedPeriod: draft.period, termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint,
      currency: "RUB", basis: "payable_amount", calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true });
  }
  for (const bad of invalid) {
    // Import a pending proposal and review its actual fingerprint, not a stale one.
    await db.update(p.rule).set({ config: bad }).where(eq(p.rule.id, custom.id));
    const before = await read();
    expect(await result(await approve())).toBe("conflict");
    expect(await read()).toEqual(before);
    expect(await posted()).toEqual(history);
    expect(await db.$count(p.programReview, eq(p.programReview.programId, scope.programId))).toBe(0);
  }
  await db.update(p.rule).set({ config }).where(eq(p.rule.id, custom.id));
  await run(await approve());
  const owner = await run(enrollPartnerReferrer(who, { ...scope, ownerUserId: world.users.memberA.userId,
    externalOwnershipVerified: true, evidence: "Approved seller" }));
  const resolved = await run(resolveReferralCode({ id: "key", issuedBy: who.id,
    grant: { ...scope, workspaceId, environment: "live", actions: ["resolve"] } },
  { productId: projectId, programId: scope.programId, code: owner.code, customerExternalId: "other-buyer" }));
  expect(resolved.commission.rules).toMatchObject([{ config: { reward: { amount: 1, currency: "RUB" } } }, { ruleId: custom.id, config }]);
  expect(await posted()).toEqual(history);
});

it("distinguishes an imported Double's reconstructed form from stored checkout terms", async () => {
  const { workspaceId, projectId, programId } = await createWorkspaceProject(db.$client, "double-rules");
  const who = { ...actor(), workspaceId };
  const scope = { projectId, programId }, id = "double-template";
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: who.id, role: "admin" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: programId, projectId, name: "Double", templateId: "double-sided",
    mode: "classic", status: "active", config: { schemaVersion: 1 } });
  await db.insert(p.rule).values({ ...scope, id, name: "Cash", type: "referrer_purchase_reward", origin: "template",
    priority: 1, isActive: true, config: { ...bonus.config, trigger: { event: "purchase" }, participantType: "referrer" } });
  const read = () => run(getPartnerProgram(who, scope));
  const imported = await read();
  expect(imported).toMatchObject({ rulesEditable: true, rewardConfig: { referrer: { value: 5 } } });
  const toggled = await run(togglePartnerRule(who, { ...scope, id, revision: imported.revision }));
  expect(await read()).toMatchObject({ mode: "classic", rules: [{ id, origin: "custom", isActive: false }] });
  let revision = toggled.revision;
  for (const rewardConfig of [imported.rewardConfig, []]) {
    revision++;
    await db.update(p.program).set({ revision, config: { rewardConfig } }).where(eq(p.program.id, programId));
    expect(await read()).toMatchObject({ revision, rulesEditable: false, rewardConfig: Array.isArray(rewardConfig) ? null : rewardConfig });
    expect(await result(togglePartnerRule(who, { ...scope, id, revision }))).toBe("forbidden");
  }
});
