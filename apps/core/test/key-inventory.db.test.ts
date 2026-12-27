import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { partnerSchema, schema, type DBType } from "@refref/coredb";
import { apiKeyAccess, apiKeyInventory } from "@refref/types";
import { authConfigFromEnv, getAuth } from "@refref/auth";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { createRequire } from "node:module";
import { signUpVerified } from "./verified-sign-up.js";
let cluster: Awaited<ReturnType<typeof startPostgres>>;
let db: DBType;
let app: Awaited<ReturnType<typeof buildApp>>;
let verifier: ReturnType<typeof getAuth>;
let userId: string;
let cookie: string;
const origin = "http://app.test";

beforeAll(async () => {
  cluster = await startPostgres();
  db = drizzle(await migratedDatabase(cluster, "key_inventory"), { schema });
  const env = parseEnv({
    REFREF_MAIL_TRANSPORT: "capture",
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: "postgres://unused@localhost/unused",
    CORE_URL: "http://core.test",
    APP_URL: origin,
    AUTH_APP_URL: "http://auth.test",
    REFERRAL_WORKER_ENABLED: "false",
  });
  app = await buildApp({ db, env, sendEmail: testEmailSender });
  verifier = getAuth(authConfigFromEnv(env, {
    db, schema, sendEmail: testEmailSender,
    logger: {
      info: (message, meta) => app.log.info(meta ?? {}, message),
      error: (message, meta) => app.log.error(meta ?? {}, message),
    },
  }));
  const result = await signUpVerified(app, {
    headers: { origin },
    payload: { email: "inventory@example.test", password: "correct-horse-battery-staple", name: "Admin" },
  });
  expect(result.statusCode).toBe(200);
  userId = result.json<{ user: { id: string } }>().user.id;
  cookie = result.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
}, 60_000);
afterAll(async () => {
  await app?.close();
  await cluster?.close();
});

const inventory = (organizationId: string, before?: string, limit = 100) =>
  app.inject({
    method: "GET",
    url: "/api/auth/refref/api-keys",
    query: { organizationId, limit: String(limit), ...(before && { before }) },
    headers: { cookie, origin },
  });

it.each(["live", "sandbox"])("finds and revokes an issued tail-page %s key across server instances", async configId => {
  const organizationId = `ws_tail_${configId}`;
  await db.insert(schema.workspace).values({ id: organizationId, name: organizationId });
  await db.insert(schema.workspaceMember).values({ workspaceId: organizationId, userId, role: "admin" });
  const issued = await app.inject({
    method: "POST", url: "/api/auth/refref/api-keys", headers: { origin, cookie },
    payload: { organizationId, configId, name: "oldest", preset: "integration", expiresIn: 7_776_000 },
  });
  expect(issued.statusCode).toBe(200);
  const { id, key } = issued.json<{ id: string; key: string }>();
  await db.insert(schema.apikey).values(Array.from({ length: 100 }, (_, i) => ({
    id: `${organizationId}_${i}`, referenceId: organizationId,
    key: `${organizationId}_excluded_${i}`, configId: "live" as const,
    name: `Later ${i}`, createdAt: sql`now() + interval '1 minute'`,
  })));
  const first = apiKeyInventory.parse((await inventory(organizationId)).json());
  expect(first.items.some(item => item.id === id)).toBe(false);
  expect(first.nextCursor).toBeTruthy();
  const result = await inventory(organizationId, first.nextCursor);
  expect(result.body).not.toContain(key);
  const last = apiKeyInventory.parse(result.json());
  expect(last.items.map(item => [item.id, item.configId])).toEqual([[id, configId]]);
  const valid = async () => (await verifier.api.verifyApiKey({ body: { key } })).valid;
  expect(await valid()).toBe(true);
  const response = await app.inject({
    method: "POST", url: "/api/auth/api-key/delete", headers: { origin, cookie },
    payload: { keyId: id, configId },
  });
  expect(response.statusCode).toBe(200);
  expect(await valid()).toBe(false);
  expect(apiKeyInventory.parse((await inventory(organizationId)).json()).nextCursor).toBeUndefined();
});
it("rechecks the current person before inventory, issuance and native key management with an old cookie", async () => {
  const id = "ws_live_person";
  await db.insert(schema.workspace).values({ id, name: id });
  await db.insert(schema.workspaceMember).values({ workspaceId: id, userId, role: "owner" });
  const issue = () => app.inject({
    method: "POST", url: "/api/auth/refref/api-keys", headers: { origin, cookie },
    payload: { organizationId: id, configId: "live", preset: "integration", name: "Eligibility" },
  });
  const count = () => db.$count(schema.apikey, eq(schema.apikey.referenceId, id));
  const denied = async () => {
    expect((await inventory(id)).statusCode).toBe(403);
    expect((await issue()).statusCode).toBe(403);
    const native = await app.inject({ method: "GET", url: "/api/auth/api-key/list",
      query: { organizationId: id, configId: "live" }, headers: { origin, cookie } });
    expect(native.statusCode).toBe(403);
    expect(await count()).toBe(0);
  };
  expect((await inventory(id)).statusCode).toBe(200);
  try {
    await db.update(schema.user).set({ emailVerified: false }).where(eq(schema.user.id, userId));
    await denied();
    await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, userId));
    for (const state of [{ service: true }, { banned: true }, { banned: true, banExpires: new Date(0) }]) {
      await db.insert(partnerSchema.accountState).values({ userId, ...state });
      await denied();
      await db.delete(partnerSchema.accountState).where(eq(partnerSchema.accountState.userId, userId));
    }
    expect((await issue()).statusCode).toBe(200);
    expect(await count()).toBe(1);
  } finally {
    await db.delete(partnerSchema.accountState).where(eq(partnerSchema.accountState.userId, userId));
    await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, userId));
  }
});
it.each([0, 1, 51, 99, 100, 101, 201])("shows all %i keys, including timestamp ties, without secret material", async (count) => {
  const id = `ws_inventory_${count}`;
  const other = `${id}_other`;
  await db.insert(schema.workspace).values([id, other].map((id) => ({ id, name: id })));
  await db.insert(schema.workspaceMember).values([id, other].map((workspaceId) => ({ workspaceId, userId, role: "admin" })));
  const rows = Array.from({ length: count + 1 }, (_, index) => ({
    id: `${id}_key_${String(index).padStart(3, "0")}`,
    key: `excluded-hash-${count}-${index}`,
    referenceId: index === count ? other : id,
    configId: index % 2 ? "sandbox" as const : "live" as const,
    name: `Service ${index}`,
    metadata: JSON.stringify({ private: "excluded-metadata" }),
    createdAt: sql`timestamp '2026-01-02 00:00:00.123456'`,
  }));
  await db.insert(schema.apikey).values(rows);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const result = await inventory(id, cursor);
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(result.body).not.toContain("excluded-");
    const page = apiKeyInventory.parse(result.json());
    expect(page.items.length).toBeLessThanOrEqual(100);
    seen.push(...page.items.map((row) => row.id));
    expect(seen.length).toBeLessThanOrEqual(count);
    cursor = page.nextCursor;
    if (cursor) {
      expect(page.items).toHaveLength(100);
      expect((await inventory(other, cursor)).statusCode).toBe(400);
    }
  } while (cursor);
  expect(seen).toEqual(rows.slice(0, count).reverse().map((row) => row.id));
  if (![51, 101, 201].includes(count)) return;

  const first = apiKeyInventory.parse((await inventory(id)).json());
  const revoked = await app.inject({
    method: "POST",
    url: "/api/auth/api-key/delete",
    headers: { origin, cookie },
    payload: { keyId: seen.at(-1), configId: "live" },
  });
  expect(revoked.statusCode).toBe(200);
  const tail = apiKeyInventory.parse((await inventory(id, first.nextCursor)).json());
  expect(tail.nextCursor).toBeUndefined();
  expect(tail.items.map((key) => key.id)).toEqual(seen.slice(first.nextCursor ? 100 : 0, -1));
  expect((await inventory(id, "invalid")).statusCode).toBe(400);
  expect((await inventory(id, undefined, 101)).statusCode).toBe(400);
  await db.update(schema.workspaceMember).set({ role: "member" }).where(and(
    eq(schema.workspaceMember.userId, userId), eq(schema.workspaceMember.workspaceId, id),
  ));
  expect((await inventory(id, first.nextCursor)).statusCode).toBe(403);
});

it("rotation: replace each client without extending expiry, crossing environments or broadening its permissions", async () => {
  const { checkClientHandover } = createRequire(import.meta.url)("../../../scripts/cutover.mjs");
  const expected: object[] = [];
  const probes: object[] = [];
  const headers = { origin, cookie };
  const workspace = await app.inject({ method: "POST", url: "/api/auth/organization/create", headers,
    payload: { name: "Handover", slug: "handover" } });
  expect(workspace.statusCode).toBe(200);
  const organizationId = workspace.json<{ id: string }>().id;
  const project = await app.inject({ method: "POST", headers, url: `/apps/v1/workspaces/${organizationId}/projects`,
    payload: { name: "Reader", url: "https://example.test" } });
  expect(project.statusCode).toBe(200);
  const projects = await db.select({ id: schema.project.id, environment: schema.project.environment }).from(schema.project)
    .where(eq(schema.project.workspaceId, organizationId));
  expect(projects.map(p => p.environment).sort()).toEqual(["live", "sandbox"]);
  const people = () => db.select().from(schema.workspaceMember).where(eq(schema.workspaceMember.workspaceId, organizationId));
  const before = await people();
  for (const { id: projectId, environment: configId } of projects) {
    const client = configId === "live" ? "Reader" : "Writer";
    const action = configId === "live" ? "read" : "write";
    const other = projects.find(p => p.id !== projectId)!;
    const permissions = { participants: [action] };
    const issue = async (expiresIn: number) => {
      const response = await app.inject({ method: "POST", headers, url: "/api/auth/refref/api-keys",
        payload: { organizationId, configId, projectIds: [projectId], name: client, preset: "custom", permissions, expiresIn } });
      expect(response.statusCode).toBe(200);
      return response.json<{ id: string; key: string; expiresAt: string }>();
    };
    const verify = async (issued: { id: string; key: string; expiresAt: string }) => {
      const check = (scope: Record<string, string[]>) => verifier.api.verifyApiKey({ body: { key: issued.key, permissions: scope } });
      const result = await check({ ...permissions, projects: [projectId] });
      expect(result.valid).toBe(true);
      expect(result.key).toMatchObject({ id: issued.id, referenceId: organizationId, configId });
      expect(apiKeyAccess(result.key?.permissions)).toEqual({ projectIds: [projectId], permissions });
      expect((await check({ participants: [action === "read" ? "write" : "read"] })).valid).toBe(false);
      expect((await check({ projects: [other.id] })).valid).toBe(false);
      expect((await verifier.api.verifyApiKey({ body: { key: issued.key, configId: other.environment } })).valid).toBe(false);
      return { key: result.key!, valid: result.valid };
    };
    const old = await issue(30 * 86400);
    const { key: source } = await verify(old);
    expected.push({ sourceId: source.id, clientId: client, workspaceId: organizationId, environment: configId,
      access: { projectIds: [projectId], permissions }, expiresAt: source.expiresAt!.getTime() });
    const next = await issue(29 * 86400);
    expect(Date.parse(next.expiresAt)).toBeLessThan(Date.parse(old.expiresAt));
    expect(next.id).not.toBe(old.id);
    await verify(next);
    const revoke = await app.inject({ method: "POST", headers, url: "/api/auth/api-key/delete",
      payload: { keyId: old.id, configId } });
    expect(revoke.statusCode).toBe(200);
    const oldValid = (await verifier.api.verifyApiKey({ body: { key: old.key } })).valid;
    expect(oldValid).toBe(false);
    const { key: replacement, valid: newValid } = await verify(next);
    probes.push({ sourceId: old.id, clientId: client, oldValid, newValid, checkedAt: Date.now(),
      keyId: replacement.id, workspaceId: replacement.referenceId,
      environment: replacement.configId, access: apiKeyAccess(replacement.permissions), expiresAt: replacement.expiresAt!.getTime() });
    const items = apiKeyInventory.parse((await inventory(organizationId)).json()).items;
    expect(items.filter(item => item.configId === configId).map(item => item.id)).toEqual([next.id]);
  }
  checkClientHandover(expected, probes);
  expect(() => checkClientHandover(expected, probes.slice(1))).toThrow(/refused/);
  expect(() => checkClientHandover(expected, probes.map(p => ({ ...p, environment: "live" })))).toThrow(/refused/);
  expect(await people()).toEqual(before);
});
