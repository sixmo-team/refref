// Local regression, not an operator admission. Run only inside a fresh Linux
// network namespace. The runner must not supply a DB URL or service credentials.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { invitationRecovery, programReturn } from "../apps/core/test/identity-journey.mjs";
import { register, session } from "./local-account.mjs";
import { intakeSale } from "./standalone-rewards.mjs";
import { denyOutside } from "./loopback.mjs";
import { migrationChains } from "../packages/coredb/scripts/migrate.mjs";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(join(root, "packages/coredb/package.json"));
const postgres = require("postgres");
const { readMigrationFiles } = require("drizzle-orm/migrator");
const host = "127.0.0.1";
const origins = {
  app: "http://localhost:3000", api: "http://localhost:3001", refer: "http://localhost:3002",
  store: "http://localhost:3003", core: "http://localhost:3004", assets: "http://localhost:3005", auth: "http://localhost:3006",
};
const secret = () => randomBytes(32).toString("hex");

// No host PostgreSQL, psql, Docker socket or existing data directory. Exercise
// the same two public migrations and least-privilege app role used in development.
async function database(dir) {
  const data = join(dir, "data"), pass = join(dir, "pw"), port = 55432;
  const adminPassword = secret(), migrationPassword = secret(), applicationPassword = secret();
  const pg = (cmd, ...args) => execFileSync(join(process.env.REFREF_PG_BIN, cmd), args, {
    cwd: dir, timeout: 45000, encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8",
      ...(process.env.REFREF_PG_LIB && { LD_LIBRARY_PATH: process.env.REFREF_PG_LIB }) },
  });
  assert.match(pg("initdb", "--version"), /PostgreSQL\) 16\./);
  writeFileSync(pass, adminPassword, { flag: "wx", mode: 0o600 });
  pg("initdb", "-D", data, "-A", "scram-sha-256", "-U", "local_admin", "--pwfile", pass, "-E", "UTF8", "--locale=C");
  pg("pg_ctl", "-D", data, "-l", join(dir, "postgres.log"), "-o", `-k ${dir} -p ${port} -h ${host} -c log_min_error_statement=panic`, "-w", "start");
  const stop = () => pg("pg_ctl", "-D", data, "-w", "-m", "fast", "stop");
  const url = (role, pw, db = "local_source") => `postgres://local_${role}:${pw}@${host}:${port}/${db}`;
  const ownerUrl = url("migrator", migrationPassword);
  const options = { max: 1, onnotice() {}, connect_timeout: 3 };
  async function using(uri, fn) {
    const sql = postgres(uri, options);
    try { return await fn(sql); } finally { await sql.end(); }
  }
  try {
    await using(url("admin", adminPassword, "postgres"), async sql => {
      const [row] = await sql`SELECT current_setting('data_directory') AS path`;
      assert.equal(row.path, data);
      await sql.unsafe(`CREATE ROLE local_migrator LOGIN PASSWORD '${migrationPassword}'`);
      await sql.unsafe(`CREATE ROLE local_app LOGIN PASSWORD '${applicationPassword}'`);
      await sql`CREATE DATABASE local_source OWNER local_migrator`;
    });
    await using(url("admin", adminPassword), async sql => {
      await sql`ALTER SCHEMA public OWNER TO local_migrator`;
      await sql`REVOKE ALL ON SCHEMA public FROM PUBLIC`;
    });
    const migrate = () => execFileSync("pnpm", ["db:migrate"], { cwd: root, timeout: 35000,
      env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: "inherit" });
    migrate();
    migrate();
    await using(ownerUrl, async sql => {
      for (const chain of migrationChains) {
        const rows = await sql`SELECT hash,created_at FROM drizzle.${sql(chain.migrationsTable)} ORDER BY id`;
        assert.deepEqual(rows.map(r => [r.hash, +r.created_at]), readMigrationFiles(chain).map(r => [r.hash, r.folderMillis]));
      }
      await sql`GRANT USAGE ON SCHEMA public TO local_app`;
      await sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO local_app`;
      await sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO local_app`;
    });
    const app = url("app", applicationPassword);
    await using(app, async sql => {
      const [rights] = await sql`SELECT NOT has_schema_privilege('drizzle','USAGE') AND NOT has_schema_privilege('public','CREATE')
        AND has_column_privilege('partner.console_admission','enabled','UPDATE')
        AND NOT has_table_privilege('partner.project_policy','UPDATE') AS valid`;
      assert.equal(rights.valid, true);
    });
    return { app, stop, using };
  } catch (error) { stop(); throw error; }
}

async function verifyWorker(context, user) {
  async function send(origin, path, headers, data, method = data === undefined ? "GET" : "POST") {
    const target = new URL(path, origin);
    assert.equal(target.origin, origin);
    const response = await context.request.fetch(target.href, { method, headers, data, maxRedirects: 0 });
    assert.ok(response.ok(), `${method} ${target.pathname}: ${response.status()}`);
    return response.json();
  }
  const core = (path, data, options) => send(origins.core, path, {
    origin: origins.app, "x-refref-user": user,
  }, data, options?.method);
  const list = await core("/api/auth/organization/list");
  assert.equal(list.length, 1);
  const workspaceId = list[0].id;
  const projects = `/apps/v1/workspaces/${workspaceId}/projects`;
  const project = await core(projects, { name: "Offline", url: origins.app });
  assert.ok(project.id && project.sandbox?.id && project.id !== project.sandbox.id);
  const { key } = await core("/api/auth/refref/api-keys", {
    organizationId: workspaceId, configId: "live", preset: "full_access", name: "Offline worker", projectIds: [project.id],
  });
  assert.ok(key);
  const console = (path, data, options) => core(`${projects}/${project.id}${path}`, data, options);
  // A separate request context keeps the Console session off the public API.
  const client = await context.browser().newContext();
  try {
    const api = async (path, data) => {
      const response = await client.request.post(`${origins.api}/v1/${path}`, {
        headers: { "x-api-key": key }, data, maxRedirects: 0,
      });
      assert.ok(response.ok(), `${path}: ${response.status()}`);
      return response.json();
    };
    const { programId, first, fact, order, payment } = await intakeSale({ origins }, { project, console, api }, false);
    assert.equal((await api("track/events", first)).eventId, fact.eventId);
    assert.equal((await api("track/events", order)).eventId, payment.eventId);
    const deadline = Date.now() + 20000;
    let rewards;
    do {
      await pause(500);
      rewards = await console("/rewards");
    } while (rewards.length === 0 && Date.now() < deadline);
    assert.equal(rewards.length, 1);
    const [reward] = rewards;
    assert.equal(reward.programId, programId);
    assert.equal(reward.currency, "USD");
    assert.equal(String(reward.amountMinor), "500");
    assert.equal(reward.fulfillmentStatus, "pending");
    await console(`/rewards/${reward.id}/fulfillment`, { externalReference: randomUUID() });
    assert.deepEqual((await console("/rewards")).map(r => [r.id, r.fulfillmentStatus]), [[reward.id, "fulfilled"]]);
  } finally { await client.close(); }
}

// Only synthetic identities are bulk-loaded. Authentication, search, role
// changes, key creation and revocation use the real browser and services.
async function verifyTeam(pg, stand, browser, page, workspace) {
  // The preceding account journeys also sign up on loopback. Better Auth
  // allows three per IP and resets after 10 s without another signup.
  const nextSignup = performance.now() + 10_100;
  const { coreRequest, workspaceTail } = await import("../apps/e2e/sanity/fixtures/journey.ts");
  const { signup } = await import("../apps/e2e/sanity/fixtures/account.ts");
  const directory = await coreRequest(page, stand, "/api/auth/organization/create", {
    name: "Offline directory", slug: `ws-${randomUUID()}`,
  });
  await pg.using(pg.app, sql => sql`
    WITH users AS (
      INSERT INTO public."user" (id, name, email, email_verified)
      SELECT 'zz' || lpad(i::text, 3, '0'), 'Directory ' || i, 'directory' || i || '@example.test', true
      FROM generate_series(1,100) i RETURNING id
    ) INSERT INTO public.workspace_member (id, workspace_id, user_id, role)
      SELECT id, ${directory.id}, id, 'member' FROM users`);
  await coreRequest(page, stand, "/api/auth/organization/set-active", { organizationId: workspace });
  await page.goto(`${origins.app}/${directory.id}/settings/members`);
  await page.getByText("101 members · 1 owners · 0 admins").waitFor();
  await page.getByRole("button", { name: "Last page" }).first().click();
  const contact = "directory100@example.test";
  const tail = page.getByRole("row").filter({ hasText: contact });
  await tail.waitFor();
  await page.getByRole("searchbox").first().fill(contact);
  await page.getByText("1–1 of 1", { exact: true }).waitFor();
  assert.ok(!decodeURIComponent(page.url()).includes(contact));
  await tail.getByRole("button", { name: "Change role" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Admin", { exact: true }).click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("101 members · 1 owners · 1 admins").waitFor();
  await pg.using(pg.app, async sql => {
    const [row] = await sql`SELECT role FROM workspace_member WHERE workspace_id=${directory.id} AND user_id='zz100'`;
    assert.equal(row.role, "admin");
  });
  const owner = await browser.newPage({ locale: "en-US" });
  const other = await browser.newPage({ locale: "en-US" });
  try {
    const remaining = nextSignup - performance.now();
    if (remaining > 0) await pause(remaining);
    await signup(stand, owner, `${origins.auth}/callback`);
    const invited = await signup(stand, other, `${origins.auth}/callback`);
    await workspaceTail(stand, owner, other, invited.email);
  } finally { await Promise.all([owner.close(), other.close()]); }
}

async function verifyStore(pg, browser, watch) {
  const { seedDemoData, demoLandingUrl } = await import("../packages/referral/dist/seed.js");
  const { drizzle } = require("drizzle-orm/postgres-js");
  const apiKey = secret(), clientSecret = secret();
  const { projectId, programId } = await pg.using(pg.app, sql =>
    seedDemoData(drizzle(sql), { apiKey, clientSecret, landingPageUrl: demoLandingUrl }));
  const env = { HOME: "/tmp", PATH: process.env.PATH, NEXT_TELEMETRY_DISABLED: "1",
    REFREF_API_URL: origins.api, REFREF_API_KEY: apiKey, REFREF_PROJECT_ID: projectId };
  const cwd = join(root, "apps/acme");
  const next = createRequire(join(cwd, "package.json")).resolve("next/dist/bin/next");
  const store = spawn(process.execPath, [next, "start", "-H", host, "-p", "3003"], {
    cwd, stdio: "ignore", env: { ...env, REFREF_PROGRAM_ID: programId, REFREF_CLIENT_SECRET: clientSecret },
  });
  const closed = once(store, "close");
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ["scripts/demo-check.mjs"], {
      cwd: root, env: { ...env, DEMO_CHECK_TIMEOUT_MS: "15000" }, timeout: 45000,
    });
    assert.match(stdout, /Demo check passed/);
    const shopper = await browser.newContext({ serviceWorkers: "block" });
    shopper.on("request", watch);
    const page = await shopper.newPage();
    await page.goto(origins.store);
    await page.waitForURL(demoLandingUrl);
    const field = name => page.getByTestId(`acme-signup-${name}`);
    const consent = page.getByRole("checkbox", { name: /use my referral link/i });
    assert.equal(await consent.isChecked(), false);
    await field("name").fill("Sender");
    await field("email").fill(`${randomUUID()}@example.test`);
    await field("password").fill(secret());
    const [init] = await Promise.all([
      page.waitForResponse(r => r.url() === `${origins.api}/v1/widget/init` && r.request().method() === "POST"),
      field("submit").click(),
    ]);
    assert.ok(init.ok());
    const widget = await init.json();
    assert.equal(widget.programId, programId);
    const link = widget.referralLinks[0].url;
    assert.equal(new URL(link).origin, origins.refer);
    await page.getByTestId("refref-widget-trigger").click();
    assert.equal(await page.getByRole("dialog").getByLabel("Your referral link").inputValue(), link);
    await shopper.close();
    const buyer = await browser.newContext({ serviceWorkers: "block" });
    buyer.on("request", watch);
    const landing = await buyer.newPage();
    const captures = [];
    buyer.on("request", r => {
      if (r.url() === `${origins.api}/v1/capture` && r.method() === "POST") captures.push(r);
    });
    await landing.goto(link);
    const permission = landing.getByRole("checkbox", { name: /use my referral link/i });
    assert.equal(await permission.isChecked(), false);
    assert.ok(new URL(landing.url()).searchParams.has("refref_handoff"));
    assert.equal(captures.length, 0);
    assert.ok(!(await buyer.cookies()).some(c => c.name === "refref_handle"));
    await permission.check();
    await landing.getByTestId("acme-signup-name").fill("Buyer");
    await landing.getByTestId("acme-signup-email").fill(`${randomUUID()}@example.test`);
    await landing.getByTestId("acme-signup-password").fill(secret());
    const [capture, signup, enrollment] = await Promise.all([
      landing.waitForResponse(r => r.url() === `${origins.api}/v1/capture` && r.request().method() === "POST")
        .then(async r => { assert.equal(r.status(), 200); return r.json(); }),
      landing.waitForResponse(`${origins.store}/api/signup`),
      landing.waitForResponse(r => r.url() === `${origins.api}/v1/widget/init` && r.request().method() === "POST"),
      landing.getByTestId("acme-signup-submit").click(),
    ]);
    assert.equal(signup.status(), 201);
    assert.equal(captures.length, 1);
    const { handle } = capture;
    assert.ok(handle && (await signup.request().headerValue("cookie"))?.split("; ").includes(`refref_handle=${handle}`));
    assert.equal(await signup.request().headerValue("referer"), null);
    assert.ok(!(await buyer.cookies()).some(c => c.name === "refref_handle"));
    const referee = await enrollment.json();
    assert.ok(referee.participantId && referee.participantId !== widget.participantId);
    const deadline = Date.now() + 15000;
    for (;;) {
      const referrals = await fetch(`${origins.api}/v1/referrals?projectId=${projectId}`, {
        headers: { "x-api-key": apiKey }, redirect: "error",
      });
      assert.equal(referrals.status, 200);
      const { data } = await referrals.json();
      const matches = data.filter(row => row.refereeParticipantId === referee.participantId);
      if (matches.length) {
        assert.deepEqual(matches.map(row => row.referrerParticipantId), [widget.participantId]);
        break;
      }
      assert.ok(Date.now() < deadline, "Missing ACME referral after consent");
      await pause(100);
    }
    await landing.getByTestId("acme-dashboard-content").waitFor();
    assert.ok(!new URL(landing.url()).searchParams.has("refref_handoff"));
    await buyer.close();
  } finally {
    store.kill();
    await closed;
  }
}
test("durable standalone deployment, worker and verified Console account with no Cloud route", { timeout: 270000 }, async () => {
  await denyOutside();
  const dir = mkdtempSync(join(tmpdir(), "refref-offline-"));
  const running = [];
  try {
    const pg = await database(dir);
    running.push(pg.stop);
    const { chromium } = createRequire(join(root, "apps/api/package.json"))("playwright");
    const { nodeAsset } = await import("../apps/assets/src/server.ts");
    const assets = createServer(async (req, res) => {
      const response = await nodeAsset(req);
      res.writeHead(response.status, response.headers).end(response.body);
    }).listen(3005, host);
    await once(assets, "listening");
    running.push(() => new Promise(resolve => assets.close(resolve)));
    for (const name of ["auth", "webapp"]) {
      const cwd = join(root, "apps", name);
      const vite = createRequire(join(cwd, "package.json")).resolve("vite");
      const { preview } = await import(pathToFileURL(vite));
      const server = await preview({ root: cwd, configFile: false, logLevel: "error",
        preview: { host, port: name === "auth" ? 3006 : 3000, strictPort: true } });
      running.push(() => server.close());
    }
    const messages = [];
    process.env.BETTER_AUTH_SECRET = secret();
    running.push(() => { delete process.env.BETTER_AUTH_SECRET; });
    for (const name of ["core", "api", "refer"]) {
      const { buildApp } = await import(`../apps/${name}/dist/app.js`);
      const { parseEnv } = await import(`../apps/${name}/dist/env.js`);
      const env = parseEnv({ DATABASE_URL: pg.app, BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET, NODE_ENV: "test", HOST: host,
        CORE_URL: origins.core, APP_URL: origins.app, AUTH_APP_URL: origins.auth, LOG_LEVEL: "silent",
        ...(name === "core" && { REFREF_MAIL_TRANSPORT: "capture", REFREF_TEAM_MEMBER_LIMIT: "101", REFERRAL_WORKER_ENABLED: "true" }) });
      const server = await buildApp({ env, ...(name === "core" && { sendEmail: async (_kind, message) => { messages.push(message); } }) });
      running.push(() => server.close());
      await server.listen({ host, port: +new URL(origins[name]).port });
      assert.equal((await fetch(`${origins[name]}/health`)).status, 200);
    }
    for (const path of ["/widget.js", "/attribution.js"]) {
      const script = await fetch(origins.assets + path, { redirect: "error" });
      assert.equal(script.status, 200);
      assert.match(script.headers.get("content-type"), /javascript/);
    }
    const browser = await chromium.launch({ executablePath: process.env.REFREF_BROWSER });
    running.push(() => browser.close());
    const context = await browser.newContext({ serviceWorkers: "block" });
    const outside = new Set(), allowed = new Set(Object.values(origins));
    const watch = request => {
      const url = new URL(request.url());
      if (/^(?:https?|wss?):$/.test(url.protocol) && !allowed.has(url.origin)) outside.add(url.origin);
    };
    context.on("request", watch);
    browser.on("context", next => next.on("request", watch));
    const email = `${randomUUID()}@example.test`;
    const stand = { origins, async readMail(to) {
      for (let n = 0; n < 100; n++) {
        const index = messages.findIndex(message => message.to === to);
        if (index >= 0) return messages.splice(index, 1)[0];
        await pause(50);
      }
      throw new Error("Missing account mail");
    } };
    const user = await register(context, stand, email, secret()).catch(() => {
      // Navigation errors can contain the verification URL.
      throw new Error("Offline account registration or verification failed");
    });
    const page = await context.newPage();
    await page.goto(origins.app);
    const account = await session(page, origins.core);
    assert.equal(account.id, user);
    assert.equal(account.verified, true);
    await page.getByRole("heading", { name: "Set up your first Project", exact: true }).waitFor({ timeout: 15000 });
    await pg.using(pg.app, async sql => {
      const [row] = await sql`SELECT m.role, a.enabled FROM workspace_member m JOIN partner.console_admission a ON m.user_id=a.user_id WHERE m.user_id=${user}`;
      assert.deepEqual({ ...row }, { role: "owner", enabled: true });
    });
    const { projectWizard, installProgram } = await import("../apps/e2e/sanity/fixtures/journey.ts");
    const workspace = new URL(page.url()).pathname.split("/")[1];
    const { projectId, sandboxId } = await projectWizard(page, origins, workspace, "Offline shop");
    const ids = [];
    for (const kind of ["referral", "loyalty"]) ids.push(await installProgram(page, origins, workspace, projectId, kind));
    await pg.using(pg.app, async sql => {
      const rows = await sql`SELECT id, project_id FROM program WHERE project_id IN (${projectId},${sandboxId})`;
      assert.deepEqual(rows.map(row => row.id).sort(), ids.sort());
      assert.ok(rows.every(row => row.project_id === projectId));
    });
    await verifyWorker(context, user);
    for (const journey of [programReturn, invitationRecovery]) {
      try { await journey(browser, stand, page, workspace); }
      catch (error) {
        // Playwright's call log can contain credentials. Keep a safe source location only.
        const line = /identity-journey\.mjs:(\d+)/.exec(error.stack)?.[1];
        throw new Error(`Account journey failed: ${journey.name}, line ${line ?? "unknown"}`);
      }
    }
    try { await verifyTeam(pg, stand, browser, page, workspace); }
    catch (error) {
      // A failed key comparison must not log the issued credential.
      const location = /(?:loopback\.integration\.test\.mjs|journey\.ts|account\.ts):\d+/.exec(error.stack)?.[0];
      throw new Error(`Team or key journey failed: ${location ?? "unknown"}`);
    }
    await verifyStore(pg, browser, watch);
    assert.deepEqual([...outside], []);
  } finally {
    for (const close of running.reverse()) await close();
    if (!existsSync(join(dir, "data/postmaster.pid"))) rmSync(dir, { recursive: true, force: true });
  }
});
