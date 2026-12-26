import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { partnerSchema, schema } from "@refref/coredb";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import type { Diagnostic } from "../src/local-diagnostics.js";

const { accountSnapshot } = createRequire(import.meta.url)("../../../scripts/local-usage.mjs");

it.each(["off", "on", "unavailable"])("localNotPosthog: successful transitions and private errors (%s)", async mode => {
  const cluster = await startPostgres();
  onTestFinished(() => cluster.close());
  const directory = await mkdtemp(join(tmpdir(), "local-diagnostics-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  if (mode === "unavailable") await chmod(directory, 0o500);
  const db = drizzle(await migratedDatabase(cluster, `diagnostics_${mode}`), { schema });
  const settings = { NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "info",
    REFERRAL_WORKER_ENABLED: "false", DATABASE_URL: "postgres://localhost/unused",
    APP_URL: "http://app.test", AUTH_APP_URL: "http://auth.test", CORE_URL: "http://core.test" };
  // No diagnostics setting at all in the default case.
  const env = parseEnv(mode === "off" ? settings : { ...settings, REFREF_LOCAL_DIAGNOSTICS: "true",
    REFREF_INSTALLATION_ID: randomUUID() });
  const logs: string[] = [];
  const inbox = new Map<string, string>();
  const app = await buildApp({ db, env, diagnosticsDirectory: directory,
    logStream: { write(line) { logs.push(line); } },
    sendEmail: async (_, mail) => { inbox.set(mail.to, mail.link); },
  });
  const api = "/api/auth/";
  const post = (action: string, payload: object, cookie = "") => app.inject({
    method: "POST", url: api + action, payload, headers: { origin: env.APP_URL, cookie },
  });
  const password = randomUUID();
  const signup = async (label: string, callbackURL: string) => {
    const email = `${label}@example.test`;
    const payload = { email, password, name: label, callbackURL };
    expect((await post("sign-up/email", payload)).statusCode).toBe(200);
    await vi.waitFor(() => expect(inbox.has(email)).toBe(true));
    const token = new URL(inbox.get(email)!).searchParams.get("token");
    const confirm = await app.inject({ url: `${api}verify-email?token=${encodeURIComponent(token!)}` });
    expect(confirm.statusCode).toBe(200);
    const cookie = confirm.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const session = await app.inject({ url: api + "get-session", headers: { cookie } });
    const { user } = session.json<{ user: { id: string; emailVerified: boolean } }>();
    expect(user.emailVerified).toBe(true);
    const memberships = await db.select().from(schema.workspaceMember).where(eq(schema.workspaceMember.userId, user.id));
    return { cookie, memberships, payload, id: user.id };
  };
  const url = "/apps/v1/local-diagnostics";
  const error = (cookie: string, payload: object, origin = env.CORE_URL) => app.inject({
    method: "POST", url, headers: { origin, cookie, "sec-fetch-site": "same-origin" }, payload,
  });
  const code = { code: "exception" };
  let other: string | undefined;
  let closed = false;
  try {
    const merchant = await signup("merchant", `${env.AUTH_APP_URL}/callback`);
    expect(merchant.memberships).toMatchObject([{ role: "owner" }]);
    const workspace = merchant.memberships[0]!.workspaceId;
    const projects = `/apps/v1/workspaces/${workspace}/projects`;
    expect((await app.inject({ url: projects, headers: { cookie: merchant.cookie } })).statusCode).toBe(200);
    const duplicate = await post("sign-up/email", merchant.payload);
    expect([200, 422]).toContain(duplicate.statusCode);
    const portal = await signup("portal", `${env.APP_URL}/participant-portal/join/prg_1234567890`);
    expect(portal.memberships).toEqual([]);
    expect((await app.inject({ url: projects, headers: { cookie: portal.cookie } })).statusCode).toBe(404);
    const active = { organizationId: workspace };
    for (let i = 0; i < 2; i++) expect((await post("organization/set-active", active, merchant.cookie)).statusCode).toBe(200);
    expect((await post("organization/set-active", active, portal.cookie)).statusCode).toBe(403);
    expect((await app.inject({ url: "/ingest/static/analytics.js" })).statusCode).toBe(404);
    expect((await error(merchant.cookie, code)).statusCode).toBe(mode === "off" ? 404 : 204);
    if (mode === "on") {
      expect((await error("", code)).statusCode).toBe(401);
      expect((await error(merchant.cookie, code, env.APP_URL)).statusCode).toBe(403);
      for (const body of [{ ...code, workspace }, { code: "secret-canary" }, { ...code, text: "secret-canary" }])
        expect((await error(merchant.cookie, body)).statusCode).toBe(400);
      expect((await error(merchant.cookie, { code: "secret-canary".repeat(30) })).statusCode).toBe(413);
      const created = await post("organization/create", { name: "Second", slug: "second-workspace" }, merchant.cookie);
      expect(created.statusCode).toBe(200);
      other = created.json<{ id: string }>().id;
      expect(other).not.toBe(workspace);
      // A member is still allowed to report a code after losing administrator privileges.
      await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.workspaceId, other));
      expect((await error(merchant.cookie, { code: "rejection" })).statusCode).toBe(204);
      // A stale active Workspace must not become an attribution after removal.
      await db.delete(schema.workspaceMember).where(eq(schema.workspaceMember.workspaceId, other));
      expect((await error(merchant.cookie, code)).statusCode).toBe(403);
      await db.insert(partnerSchema.accountState).values({ userId: portal.id, banned: true });
      expect((await error(portal.cookie, code)).statusCode).toBe(403);
      await db.delete(partnerSchema.accountState).where(eq(partnerSchema.accountState.userId, portal.id));
      for (let i = 0; i < 5; i++) expect((await error(portal.cookie, code)).statusCode).toBe(204);
      expect((await error(portal.cookie, code)).statusCode).toBe(429);
    }
    for (const { cookie } of [portal, merchant]) {
      expect((await post("sign-out", {}, cookie)).statusCode).toBe(200);
      expect((await error(cookie, code)).statusCode).toBe(mode === "off" ? 404 : 401);
      expect((await post("sign-out", {}, cookie)).statusCode).toBe(200);
    }
    const again = await post("sign-in/email", { email: merchant.payload.email, password });
    expect(again.statusCode).toBe(200);
    const cookie = again.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    expect((await app.inject({ url: projects, headers: { cookie } })).statusCode).toBe(200);
    const day = new Date().toISOString().slice(0, 10);
    const range = { from: day, to: new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10) };
    expect(await accountSnapshot(db.$client, range)).toEqual([
      { day, accountsCreated: 2, currentSessionsCreated: 1, activeUsersWithSession: 1 },
    ]);
    await db.insert(partnerSchema.accountState).values({ userId: merchant.id, service: true });
    expect(await accountSnapshot(db.$client, range)).toEqual([
      { day, accountsCreated: 1, currentSessionsCreated: 0, activeUsersWithSession: 0 },
    ]);
    await app.close();
    closed = true;
    const files = await readdir(directory);
    if (mode !== "on") {
      expect(files).toEqual([]);
      if (mode === "unavailable") expect(logs.join("")).toContain("Local diagnostics unavailable");
    } else {
      const raw = await readFile(join(directory, files.find(name => name.endsWith(".jsonl"))!), "utf8");
      expect(raw + logs.join("")).not.toMatch(/secret-canary|example\.test|session_token|token=|usr_|ses_/);
      const events: Diagnostic[] = raw.trim().split("\n").map(line => JSON.parse(line));
      const ofType = (type: Diagnostic["type"]) => events.filter(event => event.type === type);
      expect(ofType("user_sign_up")).toHaveLength(2);
      expect(ofType("session_created")).toHaveLength(3);
      expect(ofType("sign_out")).toHaveLength(2);
      const switches = ofType("workspace_changed");
      expect(switches).toMatchObject([{ workspace }, { workspace: other }]);
      const errors = ofType("client_error");
      expect(errors).toHaveLength(7);
      expect(errors[0]).toMatchObject({ workspace, code: "exception" });
      expect(errors[1]).toMatchObject({ workspace: other, code: "rejection" });
      for (const event of errors.slice(2)) expect(event).not.toHaveProperty("workspace");
    }
  } finally {
    if (!closed) await app.close();
  }
});
