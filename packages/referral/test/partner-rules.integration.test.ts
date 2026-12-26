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
  savePartnerProgram, togglePartnerRule, updatePartnerRule,
} from "../src/index.js";
import type { ReferralError } from "../src/service.js";
import { hold, lockWaiters, waitingFor } from "./helpers.js";

let close: () => Promise<void>, world: TenantWorld, db: DBType;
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
  expect(await rule()).toEqual({ ...before, updatedAt: expect.any(Date), isActive: false });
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
    const conversion = run(savePartnerProgram(who, { ...scope, revision, serverTracking: true, cash,
      currency: "USD", basis: "payable_amount" }));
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
    expect((await run(getPartnerProgram(who, scope))).rules).toEqual(rules);
  },
);
