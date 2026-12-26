import { partnerSchema as partner, schema, type DBType } from "@refref/coredb";
import { apiKeyInventory } from "@refref/types";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { publishFixture } from "../../../packages/referral/test/partner-portal-fixture.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test";
const url = "/api/auth/refref/api-keys";
let app: FastifyInstance;
let db: DBType;
let world: TenantWorld;
let close: () => Promise<void>;
let cookie: string;
let userId: string;

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_keys"), { schema });
  world = await createTenantWorld(db.$client);
  await publishFixture(db, world.p1.projectId, world.p1.programId, world.users.ownerA.userId);
  await db.insert(partner.projectPolicy).values({ projectId: world.p1.sandboxProjectId, ingress: "partner", customerKind: "individual" });
  app = await buildApp({ db, sendEmail: testEmailSender, env: parseEnv({
    NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent", DISABLE_SIGN_UP: "false",
    CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
    DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false",
  }) });
  const login = await signUpVerified(app, { headers: { origin }, payload: {
    email: "issuer@keys.test", name: "Issuer", password: "synthetic-test-password",
  } });
  userId = login.json<{ user: { id: string } }>().user.id;
  cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  await db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceA, userId, role: "admin" });
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await close?.(); } });

const issue = (change: object, from = origin) => app.inject({ method: "POST", url, headers: { origin: from, cookie },
  payload: { organizationId: world.workspaceA, configId: "live", name: "Merchant", preset: "partner",
    actions: ["classic"], projectId: world.p1.projectId, ...change },
});

it("Ключи по средам: a scoped grant is issued once, listed without its secret and immutable from the browser", async () => {
  const { projectId, programId, sandboxProjectId } = world.p1;
  const sandbox = await issue({ projectId: sandboxProjectId, configId: "sandbox" });
  expect(sandbox.statusCode).toBe(200);
  expect(sandbox.json()).toMatchObject({ key: expect.stringMatching(/^refref_sandbox_/), expiresAt: null });
  const issued = await issue({ programId, actions: ["resolve", "purchase"], expiresIn: 63_072_000 });
  expect(issued.statusCode).toBe(200);
  const { id, key } = issued.json<{ id: string; key: string }>();
  expect(key).toMatch(/^refref_live_/);
  const change = await app.inject({ method: "POST", url: "/api/auth/api-key/update", headers: { origin, cookie },
    payload: { keyId: id, configId: "live", metadata: { partnerGrant: { projectId: world.p2.projectId } } },
  });
  expect(change.statusCode).toBe(400);
  const page = await app.inject({ url, headers: { origin, cookie }, query: { organizationId: world.workspaceA } });
  expect(page.body).not.toContain(key);
  expect(page.body).not.toMatch(/metadata|issuedBy/);
  const items = apiKeyInventory.parse(page.json()).items;
  expect(items.find(item => item.id === id)).toMatchObject({ permissions: null,
    partnerGrant: { workspaceId: world.workspaceA, projectId, environment: "live", programId, actions: ["resolve", "purchase"] },
  });
  expect(items.find(item => item.configId === "sandbox")?.partnerGrant).toMatchObject({
    projectId: sandboxProjectId, programId: null, actions: ["classic"],
  });
  const revoke = await app.inject({ method: "POST", url: "/api/auth/api-key/delete", headers: { origin, cookie },
    payload: { keyId: id, configId: "live" },
  });
  expect(revoke.statusCode).toBe(200);
  expect(await db.$count(schema.apikey, eq(schema.apikey.id, id))).toBe(0);
});

it("rejects arbitrary metadata, mixed privileges, cross-project and stale issuer grants without creating keys", async () => {
  const before = await db.$count(schema.apikey);
  const { programId } = world.p1;
  for (const change of [
    { metadata: {} }, { permissions: { intake: ["write"] } }, { actions: ["resolve"] },
    { actions: ["resolve", "classic"], programId }, { actions: ["reserve"], programId },
    { actions: ["purchase"], programId: world.p2.programId }, { configId: "sandbox" },
    { projectId: world.p2.projectId }, { projectId: world.p3.projectId }, { projectIds: ["*"] },
    { expiresIn: 0 }, { expiresIn: 63_072_001 },
  ]) expect([400, 403]).toContain((await issue(change)).statusCode);
  expect((await issue({}, "https://foreign.test")).statusCode).toBe(403);
  const actor = and(eq(schema.workspaceMember.userId, userId), eq(schema.workspaceMember.workspaceId, world.workspaceA));
  await db.update(schema.workspaceMember).set({ role: "member" }).where(actor);
  try {
    expect((await issue({})).statusCode).toBe(403);
    expect(await db.$count(schema.apikey)).toBe(before);
  } finally {
    await db.update(schema.workspaceMember).set({ role: "admin" }).where(actor);
  }
});
