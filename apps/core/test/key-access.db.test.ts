import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { schema, type DBType } from "@refref/coredb";
import { apiKeyAccess } from "@refref/types";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import {
  createTenantWorld,
  migratedDatabase,
  type TenantWorld,
} from "../../../packages/coredb/test/tenant-world.js";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { signUpVerified } from "./verified-sign-up.js";

// Scoped API keys that core creates.
let app: FastifyInstance;
let db: DBType;
let world: TenantWorld;
let cluster: Awaited<ReturnType<typeof startPostgres>>;
let cookie: string;
let userId: string;
const origin = "http://app.test";
const authOrigin = "http://auth.test";

beforeAll(async () => {
  cluster = await startPostgres();
  const sql = await migratedDatabase(cluster, "key_access");
  db = drizzle(sql, { schema });
  world = await createTenantWorld(sql);
  app = await buildApp({
    db,
    sendEmail: testEmailSender,
    env: parseEnv({
      REFREF_MAIL_TRANSPORT: "capture",
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      DATABASE_URL: "postgres://unused@localhost/unused",
      CORE_URL: "http://core.test",
      APP_URL: origin,
      AUTH_APP_URL: authOrigin,
      REFERRAL_WORKER_ENABLED: "false",
    }),
  });
  const signup = await signUpVerified(app, {
    headers: { origin },
    payload: {
      email: "keys@example.test",
      password: "correct-horse-battery-staple",
      name: "Keys Test",
    },
  });
  expect(signup.statusCode, signup.body).toBe(200);
  cookie = signup.cookies
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
  userId = signup.json<{ user: { id: string } }>().user.id;
});
beforeEach(async () => {
  await db
    .insert(schema.workspaceMember)
    .values({ userId, workspaceId: world.workspaceA, role: "admin" })
    .onConflictDoNothing();
  await db
    .update(schema.workspaceMember)
    .set({ role: "admin" })
    .where(
      and(
        eq(schema.workspaceMember.userId, userId),
        eq(schema.workspaceMember.workspaceId, world.workspaceA),
      ),
    );
});
afterAll(async () => {
  await app.close();
  await cluster.close();
});

const createKey = (payload: Record<string, unknown>, from = origin) =>
  app.inject({
    method: "POST",
    url: "/api/auth/refref/api-keys",
    headers: { origin: from, cookie },
    payload: {
      organizationId: world.workspaceA,
      configId: "live",
      name: "Backend",
      preset: "integration",
      ...payload,
    },
  });

it.each(["live", "sandbox"])("issues a two-year %s key but never rounds out-of-range values", async (configId) => {
  const start = Date.now();
  const name = "k".repeat(64);
  const issued = await createKey({ configId, name, expiresIn: 63_072_000 });
  expect(issued.statusCode).toBe(200);
  expect(issued.json().name).toBe(name);
  expect((await createKey({ configId, name: name + "x" })).statusCode).toBe(400);
  const expiry = Date.parse(issued.json<{ expiresAt: string }>().expiresAt);
  expect(expiry).toBeGreaterThanOrEqual(start + 63_072_000_000);
  expect(expiry).toBeLessThanOrEqual(Date.now() + 63_072_000_000);
  for (const expiresIn of [-1, 0, 86_399, 86_400.5, 63_072_001, 731 * 86_400]) {
    expect((await createKey({ configId, expiresIn })).statusCode).toBe(400);
  }
  const permanent = await createKey({ configId });
  expect(permanent.statusCode).toBe(200);
  const never = permanent.json<{ id: string; expiresAt: string | null }>();
  expect(never.expiresAt).toBeNull();
  const persisted = await db.select({ expiresAt: schema.apikey.expiresAt }).from(schema.apikey)
    .where(eq(schema.apikey.id, never.id));
  expect(persisted).toEqual([{ expiresAt: null }]);
});
it("creates a scoped key with its permissions and Projects", async () => {
  const response = await createKey({ projectIds: [world.p1.projectId] });
  expect(response.statusCode, response.body).toBe(200);
  const created = response.json<{ id: string; key: string }>();
  expect(created.key).toMatch(/^refref_live_/);
  const [row] = await db
    .select({ permissions: schema.apikey.permissions })
    .from(schema.apikey)
    .where(eq(schema.apikey.id, created.id));
  expect(apiKeyAccess(JSON.parse(row?.permissions ?? "null"))).toEqual({
    projectIds: [world.p1.projectId],
    permissions: {
      intake: ["write"],
      participants: ["read", "write"],
      programs: ["read"],
      rewards: ["read", "fulfill"],
      webhooks: ["read", "write"],
    },
  });
  const custom = await createKey({
    preset: "custom",
    permissions: { rewards: ["read", "void", "not_an_action"] },
  });
  expect(custom.statusCode, custom.body).toBe(200);
  const [customRow] = await db
    .select({ permissions: schema.apikey.permissions })
    .from(schema.apikey)
    .where(eq(schema.apikey.id, custom.json<{ id: string }>().id));
  expect(apiKeyAccess(JSON.parse(customRow?.permissions ?? "null"))).toEqual({
    permissions: { rewards: ["read", "void"] },
  });
});

it("refuses a key that the user, the origin, or the Projects do not allow", async () => {
  expect((await createKey({}, "https://evil.example")).statusCode).toBe(403);
  // A Project of the other environment, or of another Workspace.
  for (const projectId of [world.p1.sandboxProjectId, world.p3.projectId])
    expect((await createKey({ projectIds: [projectId] })).statusCode).toBe(400);
  expect(
    (await createKey({ preset: "custom", permissions: {} })).statusCode,
  ).toBe(400);
  // A member cannot create keys.
  await db
    .update(schema.workspaceMember)
    .set({ role: "member" })
    .where(eq(schema.workspaceMember.userId, userId));
  const member = await createKey({});
  expect(member.statusCode).toBeGreaterThanOrEqual(400);
  expect(member.statusCode).toBeLessThan(500);
  // The browser cannot create an unscoped key through Better Auth.
  const direct = await app.inject({
    method: "POST",
    url: "/api/auth/api-key/create",
    headers: { origin, cookie },
    payload: {
      configId: "live",
      name: "Unscoped",
      organizationId: world.workspaceA,
    },
  });
  expect(direct.statusCode).toBe(400);
  expect(direct.body).toContain("Create API keys in the RefRef Console.");
});

it("accepts 33 and 64 character names; a rejected name or lifetime never mints a key", async () => {
  const keys = () => db.select({ id: schema.apikey.id }).from(schema.apikey)
    .where(eq(schema.apikey.referenceId, world.workspaceA)).orderBy(schema.apikey.id);
  for (const n of [33, 64]) {
    const name = "n".repeat(n);
    const result = await createKey({ name });
    expect(result.statusCode).toBe(200);
    expect(result.json().name).toBe(name);
  }
  const before = await keys();
  for (const bad of [{ name: "n".repeat(65) }, { expiresIn: 1 }, { expiresIn: 63_072_001 }]) {
    expect((await createKey(bad)).statusCode).toBe(400);
    expect(await keys()).toEqual(before);
  }
});

it("scopes 200 real Projects precisely and refuses the 201st without minting an all-Projects key", async () => {
  const projects = Array.from({ length: 201 }, (_, n) => ({
    id: `grant-${n}`, workspaceId: world.workspaceA, environment: "live" as const,
    name: `Grant ${n}`, slug: `grant-${n}`, url: `https://grant-${n}.example.test`,
  }));
  await db.transaction(async tx => {
    await tx.insert(schema.project).values(projects);
    await tx.insert(schema.project).values(projects.map(project => ({
      ...project, id: `${project.id}-sandbox`, slug: `${project.slug}-sandbox`,
      environment: "sandbox" as const, liveProjectId: project.id,
    })));
  });
  const projectIds = projects.map(p => p.id);
  const scope = projectIds.slice(0, 200);
  const issued = await createKey({ projectIds: scope });
  expect(issued.statusCode).toBe(200);
  const stored = () => db.select({ id: schema.apikey.id, permissions: schema.apikey.permissions })
    .from(schema.apikey).where(eq(schema.apikey.referenceId, world.workspaceA)).orderBy(schema.apikey.id);
  const before = await stored();
  const key = before.find(k => k.id === issued.json().id)!;
  expect(apiKeyAccess(JSON.parse(key.permissions!))?.projectIds).toEqual(scope);
  const refused = await createKey({ projectIds });
  expect(refused.statusCode).toBe(400);
  expect(refused.json().message).toContain("projectIds");
  expect(await stored()).toEqual(before);
});
