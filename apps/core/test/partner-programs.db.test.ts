import { partnerSchema as p, schema } from "@refref/coredb";
import { type ConsoleOperation, consoleContracts } from "@refref/api-contracts/apps/v1";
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
let cluster: Awaited<ReturnType<typeof startPostgres>>, world: TenantWorld, app: FastifyInstance;
let owner: Awaited<ReturnType<typeof login>>, member: typeof owner;
async function login(role: "admin" | "member") {
  const session = await signUpVerified(app, { headers: { origin },
    payload: { email: `${role}@seller.test`, password: "synthetic-test-password", name: role } });
  const userId = session.json<{ user: { id: string } }>().user.id;
  await app.db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceA, userId, role });
  return { userId, cookie: session.cookies.map(({ name, value }) => `${name}=${value}`).join("; ") };
}
beforeAll(async () => {
  cluster = await startPostgres();
  const sql = await migratedDatabase(cluster, "program_api");
  world = await createTenantWorld(sql);
  app = await buildApp({ db: drizzle(sql, { schema }), sendEmail: testEmailSender,
    env: parseEnv({ NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
      CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
      DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false" }) });
  owner = await login("admin");
  member = await login("member");
  await app.db.insert(p.projectPolicy).values({ projectId: world.p2.sandboxProjectId, ingress: "partner", customerKind: "individual" });
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await cluster?.close(); } });
function send(user: typeof owner, op: ConsoleOperation, data: Record<string, unknown>, projectId = world.p2.sandboxProjectId) {
  return app.inject({ ...consoleRequest(op, { workspaceId: world.workspaceA, projectId }, data),
    headers: { origin, cookie: user.cookie, "x-refref-user": user.userId } });
}

it("memberShell: one slot, presentation only, no hidden coupon or status escalation", async () => {
  const create = (patch = {}) => send(member, "partner.create", { name: "Readers", templateId: "single-sided", ...patch });
  for (const wrong of [{ templateId: "affiliate" }, { status: "active" }, { name: " " }, { name: "x".repeat(101) }])
    expect((await create(wrong)).statusCode).toBe(400);
  const results = await Promise.all([create(), create()]);
  expect(results.map(x => x.statusCode).sort()).toEqual([200, 409]);
  const shell = consoleContracts["partner.create"].response.parse(results.find(r => r.statusCode === 200)!.json());
  expect(shell.status).toBe("pending_setup");
  const { programId, revision } = shell;
  const edit = (patch: object) => send(member, "partner.update", { programId, revision, ...patch });
  for (const patch of [{ name: "a", actions: [] }, { selfService: true }, { serverTracking: true }, { status: "active" },
    { brandConfig: { primaryColor: "#ffffff", landingPageUrl: "javascript:alert(1)" } }]) expect((await edit(patch)).statusCode).toBe(400);
  expect((await edit({ brandConfig: { primaryColor: "#aa22cc", landingPageUrl: "https://unrelated.example.test/" } })).statusCode).not.toBe(200);
  const saved = await edit({ brandConfig: { primaryColor: "#aa22cc", landingPageUrl: world.p2.landingPageUrl } });
  expect(saved.statusCode).toBe(200);
  expect((await edit({ name: "stale" })).statusCode).toBe(409);
  const data = { programId, revision: saved.json().revision, cash: { valueType: "fixed", currency: "EUR", value: 0.01 } };
  expect((await send(member, "partner.configure", data)).statusCode).toBe(403);
  expect((await send(owner, "partner.configure", { ...data, cash: { ...data.cash, value: 0.001 } })).statusCode).toBe(400);
  const single = await send(owner, "partner.configure", data);
  expect(single.json().status).toBe("active");
  const view = await send(member, "partner.get", { programId });
  expect(view.json().rules).toMatchObject([{ type: "referrer_purchase_reward", isActive: true }]);
  expect(view.json()).not.toHaveProperty("approvedBy");
  expect((await send(member, "partner.settings", { programId })).statusCode).toBe(403);
  expect((await send(owner, "partner.get", { programId }, world.p1.sandboxProjectId)).statusCode).toBe(404);
  expect((await send(member, "partner.archive", { programId, revision: single.json().revision })).statusCode).toBe(403);
});

it("only an untouched shell releases its template slot", async () => {
  const newShell = () => send(member, "partner.create", { name: "Unused", templateId: "double-sided" });
  const shell = (await newShell()).json();
  const deleted = await send(owner, "partner.archive", { programId: shell.programId, revision: shell.revision });
  expect(deleted.json().status).toBe("deleted");
  expect((await send(member, "partner.get", { programId: shell.programId })).statusCode).toBe(404);
  const next = await newShell();
  expect(next.statusCode).toBe(200);
  expect(next.json().programId).not.toBe(shell.programId);
});
