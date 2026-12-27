import { type ConsoleOperation, consoleContracts } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test";
let close: () => Promise<void>, world: TenantWorld, app: FastifyInstance;
type Session = { userId: string; cookie: string };
let admin: Session, member: Session;
async function login(role: "admin" | "member") {
  const session = await signUpVerified(app, { headers: { origin },
    payload: { email: `${role}@rules.test`, password: "synthetic-test-password", name: role } });
  const userId = session.json<{ user: { id: string } }>().user.id;
  await app.db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceA, userId, role });
  return { userId, cookie: session.cookies.map(({ name, value }) => `${name}=${value}`).join("; ") };
}
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  const client = await migratedDatabase(cluster, "rules_api");
  world = await createTenantWorld(client);
  app = await buildApp({ db: drizzle(client, { schema }), sendEmail: testEmailSender,
    env: parseEnv({ NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
      CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
      DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false" }) });
  admin = await login("admin");
  member = await login("member");
  for (const project of [world.p1, world.p2]) await app.db.insert(p.projectPolicy).values({
    projectId: project.sandboxProjectId, ingress: "partner", customerKind: "individual",
  });
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await close?.(); } });
function send(op: ConsoleOperation, data: Record<string, unknown>, user = admin, projectId = world.p2.sandboxProjectId) {
  return app.inject({ ...consoleRequest(op, { workspaceId: world.workspaceA, projectId }, data),
    headers: { origin, cookie: user.cookie, "x-refref-user": user.userId } });
}
const bonus = {
  name: "Starter", type: "welcome_bonus", priority: 3, isActive: false,
  config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee",
    reward: { type: "cash", amount: 5, unit: "fixed", currency: "USD" } },
};

it("scopedRuleWriters: all five operations require current admin, project and revision; reorder is atomic", async () => {
  const first = world.p1.sandboxProjectId;
  const setup = async (projectId: string) => {
    const created = await send("partner.create", { templateId: "single-sided", name: "Single" }, admin, projectId);
    const { programId, revision } = consoleContracts["partner.create"].response.parse(created.json());
    const config = await send("partner.configure", { programId, revision,
      cash: { valueType: "fixed", value: 10, currency: "USD" } }, admin, projectId);
    expect(config.json().status).toBe("active");
    return programId;
  };
  const foreignProgram = await setup(first);
  const foreign = (await send("partner.get", { programId: foreignProgram }, admin, first)).json();
  const foreignId = foreign.rules[0].id;
  const programId = await setup(world.p2.sandboxProjectId);
  const read = async () => consoleContracts["partner.get"].response.parse((await send("partner.get", { programId }, member)).json());
  const initial = await read();
  let revision = initial.revision;
  async function write(op: ConsoleOperation, fields: Record<string, unknown>) {
    const data = { programId, revision, ...fields };
    expect((await send(op, data, member)).statusCode).toBe(403);
    expect((await send(op, data, admin, first)).statusCode).toBe(404);
    const ok = await send(op, data);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ programId, revision: revision + 1 });
    expect((await send(op, data)).statusCode).toBe(409);
    revision++;
    return ok.json();
  }
  const { id } = await write("partner.ruleCreate", bonus);
  expect((await read()).rules).toContainEqual(expect.objectContaining({ id, origin: "custom", isActive: false }));
  const config = { ...bonus.config, trigger: { event: "purchase" }, participantType: "referrer" };
  for (const op of ["partner.ruleUpdate", "partner.ruleToggle", "partner.ruleRemove"] as const) {
    const data = { programId, revision, id: foreignId, ...(op === "partner.ruleUpdate" && { config }) };
    expect((await send(op, data)).statusCode).toBe(404);
  }
  await write("partner.ruleUpdate", { id, config, description: "Extra purchase reward" });
  expect((await write("partner.ruleToggle", { id })).isActive).toBe(true);
  const before = await read();
  const own = { ruleId: id, priority: 120 };
  const reorder = (ruleId: string) => send("partner.ruleReorder", { programId, revision,
    ruleOrders: [own, { ruleId, priority: 5 }] });
  expect((await reorder(foreignId)).statusCode).toBe(404);
  expect((await reorder(id)).statusCode).toBe(400);
  expect(await read()).toEqual(before);
  const ruleOrders = [own, { ruleId: initial.rules[0]!.id, priority: 20 }];
  expect((await write("partner.ruleReorder", { ruleOrders })).ruleOrders).toEqual(ruleOrders);
  expect((await read()).rules).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, priority: 120, config, isActive: true }),
    expect.objectContaining({ id: initial.rules[0]!.id, priority: 20, origin: "custom" }),
  ]));
  expect((await write("partner.ruleRemove", { id })).isActive).toBe(false);
  expect((await read()).rules).toContainEqual(expect.objectContaining({ id, priority: 120, config, isActive: false }));
  expect((await send("partner.get", { programId: foreignProgram }, admin, first)).json()).toEqual(foreign);
  const archived = await send("partner.archive", { programId, revision });
  expect(archived.json().status).toBe("archived");
  expect((await send("partner.ruleToggle", { programId, id, revision: archived.json().revision })).statusCode).toBe(403);
});

it("strict classic forms reject action injection, invalid priorities and unexecutable money", async () => {
  const projectId = world.p2.sandboxProjectId;
  const programId = "legacy-form";
  await app.db.insert(p.program).values({ projectId, id: programId, mode: "classic", status: "active",
    name: "Historic", templateId: "historic" });
  const scope = { programId, revision: 1 };
  for (const patch of [{ actions: [] }, { origin: "template" }, { priority: -1 }, { priority: 0.1 }, { priority: 2 ** 31 },
    { config: { ...bonus.config, actions: [] } }, { config: { ...bonus.config, trigger: { event: "unknown" } } },
    ...[{ unit: "percentage" }, { minPurchaseAmount: 2 }, { validityDays: 1 }].map(extra => ({
      config: { ...bonus.config, reward: { ...bonus.config.reward, ...extra } },
    }))]) {
    const response = await send("partner.ruleCreate", { ...scope, ...bonus, isActive: true, ...patch });
    expect(response.statusCode).toBe(400);
  }
  const legal = await send("partner.ruleCreate", { ...scope, ...bonus });
  const { id, revision } = consoleContracts["partner.ruleCreate"].response.parse(legal.json());
  expect((await send("partner.ruleUpdate", { programId, revision, id, actions: [] })).statusCode).toBe(400);
});

it("keeps the edited USD amount and priority under the original ID after retiring a classic rule", async () => {
  const projectId = world.p2.sandboxProjectId;
  const programId = "legacy-rewards";
  await app.db.insert(p.program).values({ id: programId, projectId, mode: "classic", name: "Rewards",
    templateId: "legacy-rewards", status: "active" });
  const config = { ...bonus.config, trigger: { event: "purchase" }, participantType: "referrer",
    reward: { ...bonus.config.reward, amount: 1 } };
  const created = await send("partner.ruleCreate", { programId, revision: 1, name: "Cash", type: "referrer_purchase_reward", config });
  const { id, revision } = consoleContracts["partner.ruleCreate"].response.parse(created.json());
  const read = async () => (await send("partner.get", { programId }, member)).json().rules;
  expect(await read()).toMatchObject([{ id, config, isActive: true }]);
  const edited = { ...config, reward: { ...config.reward, amount: 2 } };
  const change = await send("partner.ruleUpdate", { programId, revision, id, config: edited });
  expect(await read()).toMatchObject([{ id, config: edited, isActive: true }]);
  const toggle = (revision: number) => send("partner.ruleToggle", { programId, revision, id });
  const off = await toggle(change.json().revision);
  expect(off.json()).toMatchObject({ id, isActive: false });
  const on = await toggle(off.json().revision);
  expect(on.json()).toMatchObject({ id, isActive: true });
  const reorder = await send("partner.ruleReorder", { programId, revision: on.json().revision, ruleOrders: [{ ruleId: id, priority: 17 }] });
  expect(await read()).toMatchObject([{ id, priority: 17, isActive: true }]);
  expect((await send("partner.ruleRemove", { programId, revision: reorder.json().revision, id })).statusCode).toBe(200);
  expect(await read()).toMatchObject([{ id, priority: 17, config: edited, isActive: false }]);
});
