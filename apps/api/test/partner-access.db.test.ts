import { authConfigFromEnv, getAuth, type Auth } from "@refref/auth";
import { partnerSchema as partner, schema, type DBType } from "@refref/coredb";
import { apiKeyPresetPermissions, apiKeyStatements, partnerKeyStatements, type PartnerGrant } from "@refref/types";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { publishFixture } from "../../../packages/referral/test/partner-portal-fixture.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";

const host = "partner.example.test:4310";
const direct = "classic-api.example.test:4310";
const env = { ...silentProductionEnv, PARTNER_ORIGIN: `https://${host}`,
  CLASSIC_API_ORIGIN: `https://${direct}`, CLASSIC_REFER_ORIGIN: "https://classic-refer.example.test:4310" };
let first: FastifyInstance;
let second: FastifyInstance;
let db: DBType;
let world: TenantWorld;
let auth: Auth;
let close: () => Promise<void>;

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_api"), { schema });
  world = await createTenantWorld(db.$client);
  for (const project of [world.p1, world.p2])
    await publishFixture(db, project.projectId, project.programId, world.users.ownerA.userId);
  auth = getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
  [first, second] = await Promise.all([buildApp({ env, db }), buildApp({ env, db })]);
}, 60_000);
afterAll(async () => {
  try { await Promise.all([first?.close(), second?.close()]); } finally { await close?.(); }
});

function issue(change: Partial<PartnerGrant> = {}) {
  const userId = world.users.adminA.userId;
  const grant: PartnerGrant = { workspaceId: world.workspaceA, environment: "live", projectId: world.p1.projectId,
    programId: null, actions: ["classic"], ...change };
  return auth.api.createApiKey({ body: { name: "Merchant", configId: grant.environment,
    organizationId: grant.workspaceId, userId, ...partnerKeyStatements(grant, userId) } });
}
const read = (key: string, app = first, authority = host, id = world.p1.programId) => app.inject({
  url: `/tracking/v1/programs/${id}`, headers: { host: authority, "x-api-key": key, "x-forwarded-host": host },
});

it("leaves tracking unpublished without a partner origin", async () => {
  const app = await buildApp({ env: silentProductionEnv, db });
  try {
    expect((await read((await issue()).key, app)).statusCode).toBe(404);
  } finally { await app.close(); }
});

it("separates native, dedicated and classic credentials and hides foreign programs", async () => {
  const { projectId, programId } = world.p1;
  const classic = await issue();
  const dedicated = await issue({ programId, actions: ["resolve", "purchase"] });
  const sandbox = await issue({ environment: "sandbox" });
  const native = await auth.api.createApiKey({ body: { name: "Native", configId: "live",
    userId: world.users.ownerA.userId, organizationId: world.workspaceA,
    permissions: apiKeyStatements(apiKeyPresetPermissions.full_access) } });
  const own = await read(classic.key);
  expect(own.statusCode).toBe(200);
  expect(own.json()).toEqual({ success: true, data: {
    id: programId, productId: projectId, programTemplateId: "single-sided", name: "Readers", status: "active",
    startDate: null, endDate: null, createdAt: expect.any(String), updatedAt: expect.any(String),
    config: { selfService: { termsId: `${programId}-terms` } },
  } });
  expect((await read(classic.key, second, direct)).json()).toEqual(own.json());
  expect((await read(classic.key, first, "unknown.test")).statusCode).toBe(404);
  expect((await read("invalid")).statusCode).toBe(401);
  for (const key of [dedicated.key, sandbox.key, native.key]) expect((await read(key)).statusCode).toBe(403);
  for (const id of [world.p2.programId, world.p3.programId, "missing"]) {
    const hidden = await read(classic.key, first, host, id);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json()).toEqual({ error: "Not Found", message: "Program not found" });
  }
  for (const key of [classic.key, dedicated.key]) {
    const denied = await first.inject({ url: "/v1/reward-rules", query: { projectId, programId }, headers: { "x-api-key": key } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
  }
  expect(await db.$count(partner.event)).toBe(0);
  expect(await db.$count(partner.acceptance)).toBe(0);
});

it("checks the issuer, publication, enabled state and expiry on every replica", async () => {
  const { id, key } = await issue();
  const actor = eq(schema.workspaceMember.id, world.users.adminA.memberId);
  const program = eq(partner.program.id, world.p1.programId);
  try {
    await db.update(schema.workspaceMember).set({ role: "member" }).where(actor);
    expect((await read(key, second)).statusCode).toBe(403);
    await db.update(schema.workspaceMember).set({ role: "admin" }).where(actor);
    await db.update(partner.program).set({ revision: sql`${partner.program.revision}+1`, status: "pending_approval" }).where(program);
    expect((await read(key)).statusCode).toBe(404);
    await db.update(partner.program).set({ revision: sql`${partner.program.revision}+1`, status: "active", selfService: false }).where(program);
    expect((await read(key)).statusCode).toBe(404);
    await db.update(partner.program).set({ revision: sql`${partner.program.revision}+1`, selfService: true, config: { selfService: { termsId: "stale" } } }).where(program);
    expect((await read(key)).statusCode).toBe(404);
    await db.update(partner.program).set({ revision: sql`${partner.program.revision}+1`, config: { selfService: { termsId: `${world.p1.programId}-terms` } } }).where(program);
    expect((await read(key)).statusCode).toBe(200);
    await db.update(schema.apikey).set({ enabled: false }).where(eq(schema.apikey.id, id));
    expect((await read(key, second)).statusCode).toBe(401);
    await db.update(schema.apikey).set({ enabled: true, expiresAt: new Date(0) }).where(eq(schema.apikey.id, id));
    expect((await read(key)).statusCode).toBe(401);
  } finally {
    await db.update(schema.workspaceMember).set({ role: "admin" }).where(actor);
    await db.update(partner.program).set({ revision: sql`${partner.program.revision}+1`, selfService: true, status: "active",
      config: { selfService: { termsId: `${world.p1.programId}-terms` } } }).where(program);
  }
});

it("shares the 120/minute counter across both authorities and replicas, but not keys, and fails closed on a store error", async () => {
  const { key, id } = await issue();
  const other = await issue({ projectId: world.p2.projectId });
  for (let i = 0; i < 11; i++) expect((await read(key, i % 2 ? first : second)).statusCode).toBe(200);
  const bucket = eq(schema.requestLimit.key, `partner:key:${id}`);
  const count = await db.select({ count: schema.requestLimit.count }).from(schema.requestLimit).where(bucket);
  expect(count).toEqual([{ count: 11 }]);
  await db.update(schema.requestLimit).set({ count: 119 }).where(bucket);
  expect((await read(key, first, direct)).statusCode).toBe(200);
  const limited = await read(key, second);
  expect(limited.statusCode).toBe(429);
  expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  expect(Number(limited.headers["retry-after"])).toBeLessThanOrEqual(60);
  expect((await read(other.key, second, host, world.p2.programId)).statusCode).toBe(200);
  await db.update(schema.requestLimit).set({ resetAt: new Date(0) }).where(bucket);
  expect((await read(key, second)).statusCode).toBe(200);
  // The next increment fails in PostgreSQL. Never run the operation without its count.
  await db.update(schema.requestLimit).set({ count: 2_147_483_647 }).where(bucket);
  const unavailable = await read(key);
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.json()).toEqual({ error: "Service Unavailable", message: "API key verification unavailable" });
});

it("an explicitly limited merchant key stops at two uses across replicas and aliases", async () => {
  const { key, id } = await issue();
  await db.update(schema.apikey).set({ rateLimitEnabled: true, rateLimitMax: 2, rateLimitTimeWindow: 60_000 })
    .where(eq(schema.apikey.id, id));
  expect((await read(key)).statusCode).toBe(200);
  expect((await read(key, second, direct)).statusCode).toBe(200);
  const denied = await read(key);
  expect(denied.statusCode).toBe(429);
  expect(Number(denied.headers["retry-after"])).toBeGreaterThan(0);
  expect((await read((await issue()).key)).statusCode).toBe(200);
});
