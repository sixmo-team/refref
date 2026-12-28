// Local regression, not an operator admission. Run only inside a fresh Linux
// network namespace. The runner must not supply a DB URL or service credentials.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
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
import { invitationRecovery, programReturn, personalSettings, leaveWorkspace, switchPerson } from "../apps/core/test/identity-journey.mjs";
import { register, session } from "./local-account.mjs";
import { intakeSale } from "./standalone-rewards.mjs";
import { denyOutside } from "./loopback.mjs";
import { database } from "./loopback-postgres.mjs";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(join(root, "packages/coredb/package.json"));
const host = "127.0.0.1";
const origins = {
  app: "http://localhost:3000", api: "http://localhost:3001", refer: "http://localhost:3002",
  store: "http://localhost:3003", core: "http://localhost:3004", assets: "http://localhost:3005", auth: "http://localhost:3006",
};
const secret = () => randomBytes(32).toString("hex");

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
    await landing.getByTestId("purchase-link").click();
    const endpoint = `${origins.store}/api/purchase`;
    landing.once("dialog", dialog => dialog.accept());
    const [payment] = await Promise.all([
      landing.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST"),
      landing.getByTestId("purchase-pro").click(),
    ]);
    assert.equal(payment.status(), 200);
    const data = payment.request().postDataJSON();
    assert.deepEqual(data, { planId: "pro", requestId: data.requestId });
    const paid = await payment.json();
    assert.equal(paid.invoiceId, `acme-invoice:${data.requestId}`);
    assert.equal(paid.amountMinor, "2999");
    assert.equal(paid.currency, "USD");
    const retry = body => buyer.request.post(endpoint, { data: body, maxRedirects: 0 });
    assert.equal((await retry({ ...data, amountMinor: "1" })).status(), 400);
    assert.equal((await retry({ ...data, planId: "basic" })).status(), 409);
    const replay = await retry(data);
    assert.equal(replay.status(), 200);
    assert.deepEqual(await replay.json(), paid);
    const until = Date.now() + 20000;
    let reward;
    while (!reward) {
      const response = await fetch(`${origins.api}/v1/rewards?projectId=${projectId}`, {
        headers: { "x-api-key": apiKey }, redirect: "error",
      });
      assert.equal(response.status, 200);
      const { rewards } = await response.json();
      // demo-check ran a different real purchase on this project. Scope
      // uniqueness to the event returned by this buyer's invoice.
      const matching = rewards.filter(item => item.eventId === paid.eventId);
      assert.ok(matching.length <= 1, "Duplicate ACME credit");
      [reward] = matching;
      if (!reward) {
        assert.ok(Date.now() < until, "Missing ACME credit after purchase");
        await pause(250);
      }
    }
    assert.equal(reward.eventId, paid.eventId);
    assert.equal(reward.beneficiary.participantId, widget.participantId);
    assert.equal(reward.money.netAmountMinor, "600");
    assert.equal(reward.money.currency, "USD");
    const [wallet] = await Promise.all([
      page.waitForResponse(r => r.url() === `${origins.api}/v1/widget/rewards` && r.request().method() === "GET"),
      page.reload(),
    ]);
    assert.equal(wallet.status(), 200);
    const { items, summary } = await wallet.json();
    assert.equal(summary.rewardCount, 1);
    assert.deepEqual(items.map(item => [item.id, item.money.netAmountMinor]), [[reward.id, "600"]]);
    await page.getByTestId("refref-widget-trigger").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("tab", { name: /^Rewards/ }).click();
    await dialog.getByText("$6.00 cash", { exact: false }).waitFor();
    await shopper.close();
    await buyer.close();
  } finally {
    store.kill();
    await closed;
  }
}
test("durable standalone deployment, SMTP, worker and ACME payment with no Cloud route", { timeout: 420000 }, async () => {
  await denyOutside();
  const { tsImport } = createRequire(join(root, "apps/core/package.json"))("tsx/esm/api");
  const { withRelay, htmlPart } = await tsImport("../apps/core/test/mail-relay.ts", import.meta.url);
  const { publishFixture } = await tsImport("../packages/referral/test/partner-portal-fixture.ts", import.meta.url);
  await withRelay("starttls", "accept", relay => exercise(relay, htmlPart, publishFixture));
});

async function exercise(relay, htmlPart, publishFixture) {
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
    const profile = join(dir, "mail.json");
    writeFileSync(profile, JSON.stringify(relay.profile), { mode: 0o400, flag: "wx" });
    process.env.BETTER_AUTH_SECRET = secret();
    running.push(() => { delete process.env.BETTER_AUTH_SECRET; });
    for (const name of ["core", "api", "refer"]) {
      const { buildApp } = await import(`../apps/${name}/dist/app.js`);
      const { parseEnv } = await import(`../apps/${name}/dist/env.js`);
      const env = parseEnv({ DATABASE_URL: pg.app, BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET, NODE_ENV: "test", HOST: host,
        CORE_URL: origins.core, APP_URL: origins.app, AUTH_APP_URL: origins.auth, LOG_LEVEL: "silent",
        ...(name === "core" && { REFREF_MAIL_FILE: profile, REFREF_TEAM_MEMBER_LIMIT: "101", REFERRAL_WORKER_ENABLED: "true" }) });
      const server = await buildApp({ env });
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
        const index = relay.messages.findIndex(raw => raw.split("\r\n\r\n", 1)[0].split("\r\n").includes(`To: ${to}`));
        if (index >= 0) {
          assert.ok(relay.envelope.includes(`RCPT TO:<${to}>`));
          return { to, html: htmlPart(relay.messages.splice(index, 1)[0]) };
        }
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
    await verifyDirectory(context, workspace, projectId);
    await verifyWorker(context, user);
    async function identity(journey) {
      try { await journey(browser, stand, page, workspace); }
      catch (error) {
        // Playwright's call log can contain credentials. Keep a safe source location only.
        const line = /identity-journey\.mjs:(\d+)/.exec(error.stack)?.[1];
        throw new Error(`Account journey failed: ${journey.name}, line ${line ?? "unknown"}`);
      }
    }
    await identity(programReturn);
    await identity(invitationRecovery);
    try { await verifyTeam(pg, stand, browser, page, workspace); }
    catch (error) {
      // A failed key comparison must not log the issued credential.
      const location = /(?:loopback\.integration\.test\.mjs|journey\.ts|account\.ts):\d+/.exec(error.stack)?.[0];
      throw new Error(`Team or key journey failed: ${location ?? "unknown"}`);
    }
    await verifyPortal(pg, stand, browser, page, workspace, user, publishFixture);
    await verifyCoupon(pg, stand, page, workspace, user);
    await verifyStore(pg, browser, watch);
    // Three more real registrations from the same IP, without resetting the limiter.
    await pause(10_100);
    await identity(personalSettings);
    await identity(leaveWorkspace);
    // This signs the merchant out; no owner actions may follow it.
    await identity(switchPerson);
    assert.equal(relay.plaintextSecrets, false);
    assert.deepEqual([...outside], []);
  } finally {
    for (const close of running.reverse()) await close();
    if (!existsSync(join(dir, "data/postmaster.pid"))) rmSync(dir, { recursive: true, force: true });
  }
}

async function verifyPortal(pg, stand, browser, owner, workspace, actor, publishFixture) {
  const { coreRequest } = await import("../apps/e2e/sanity/fixtures/journey.ts");
  const { drizzle } = require("drizzle-orm/postgres-js");
  const portal = `${origins.app}/participant-portal`;
  const client = await browser.newContext({ locale: "ru-RU", viewport: { width: 375, height: 812 }, serviceWorkers: "block" });
  try {
    await register(client, stand, `${randomUUID()}@example.test`, secret()).catch(() => {
      throw new Error("Portal account could not verify its email");
    });
    const page = await client.newPage();
    await page.goto(portal);
    await page.getByText(/^Нет подключённых проектов/).waitFor();
    const projects = [];
    for (const code of ["sky761", "ocean234"]) {
      const project = await coreRequest(owner, stand, `/apps/v1/workspaces/${workspace}/projects`, { name: code, url: origins.app });
      const program = randomUUID();
      // Only the published terms and admission policy are fixtures. The buyer
      // has no merchant role and must claim each code through the real portal.
      await pg.provision(sql => publishFixture(drizzle(sql), project.id, program, actor));
      await page.goto(`${portal}/join/${program}`);
      await page.getByRole("heading", { name: "Readers" }).waitFor();
      const input = page.getByLabel("Промокод", { exact: true });
      await input.fill(code);
      await page.getByText(/^Код доступен/).waitFor();
      const accept = page.getByRole("checkbox");
      const join = page.getByRole("button", { name: "Подключиться и получить код" });
      assert.equal(await join.isDisabled(), true);
      await input.press("Tab");
      assert.ok(await accept.evaluate(el => el === document.activeElement));
      await page.keyboard.press("Space");
      await page.keyboard.press("Tab");
      assert.ok(await join.evaluate(el => el === document.activeElement));
      await page.keyboard.press("Enter");
      await page.waitForURL(`${portal}?productId=${project.id}`);
      await page.locator("section code").filter({ hasText: code }).first().waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      projects.push({ id: project.id, code });
    }
    const [a, b] = projects;
    const second = await client.newPage();
    await second.goto(`${portal}?productId=${a.id}`);
    const codes = tab => tab.locator('section[aria-label="Readers"] code').first();
    await codes(second).waitFor();
    assert.equal(await codes(second).innerText(), a.code);
    assert.equal(await codes(page).innerText(), b.code);
    // Hold the real response for B. A navigation must either abort the old
    // read or discard its result; the other tab can still use B.
    const queued = Promise.withResolvers(), resume = Promise.withResolvers();
    const path = `**/partner/projects/${b.id}/summary*`;
    await page.route(path, async route => {
      const response = await route.fetch({ maxRedirects: 0 });
      queued.resolve(response.status());
      await resume.promise;
      await route.fulfill({ response });
    });
    try {
      await page.reload();
      assert.equal(await Promise.race([queued.promise, pause(15000, 0, { ref: false })]), 200);
      await page.locator("#partner-project").selectOption(a.id);
      await page.waitForURL(`${portal}?productId=${a.id}`);
      await second.locator("#partner-project").selectOption(b.id);
      await second.waitForURL(`${portal}?productId=${b.id}`);
      await codes(page).waitFor();
    } finally {
      resume.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }
    for (const [tab, own, other] of [[page, a, b], [second, b, a]]) {
      await codes(tab).waitFor();
      assert.equal(await codes(tab).innerText(), own.code);
      assert.equal(await tab.locator("code").filter({ hasText: other.code }).count(), 0);
    }
  } finally { await client.close(); }
}

async function verifyCoupon(pg, stand, page, workspace, user) {
  const { coreRequest } = await import("../apps/e2e/sanity/fixtures/journey.ts");
  const projects = `/apps/v1/workspaces/${workspace}/projects`;
  const { id: projectId } = await coreRequest(page, stand, projects, { name: "Coupons", url: origins.app });
  const participantId = randomUUID();
  await pg.provision(async sql => {
    const { drizzle } = require("drizzle-orm/postgres-js");
    const { schema, partnerSchema } = await import("../packages/coredb/dist/index.js");
    const db = drizzle(sql);
    await db.insert(partnerSchema.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
    await db.insert(schema.participant).values({ id: participantId, projectId, kind: "individual", externalId: "recipient",
      provenance: { principal: "system:seed", operation: "offline-coupon" } });
  });
  const partner = async (path, data) => {
    const response = await page.request.fetch(`${origins.core}${projects}/${projectId}/partner/${path}`, {
      method: data ? "POST" : "GET", data, headers: { origin: origins.app, "x-refref-user": user }, maxRedirects: 0,
    });
    try {
      assert.equal(response.status(), 200, path);
      return await response.json();
    } finally { await response.dispose(); }
  };
  const { programId, revision } = await partner("programs", { name: "Welcome", templateId: "single-sided" });
  await partner(`programs/${programId}/configure`, { revision,
    signupDiscount: { type: "discount", amount: 10, unit: "percent", currency: "USD" } });
  const { eventId } = await partner("events", { programId, participantId, eventType: "signup" });
  const { rewardIds } = await partner(`activity/${eventId}`);
  assert.equal(rewardIds.length, 1);
  const { metadata } = await partner(`rewards/${rewardIds[0]}`);
  assert.match(metadata.couponCode, /^REF-[A-Z0-9]{6}$/);
  await page.goto(`${origins.app}/${workspace}/${projectId}/rewards?directory=partner`);
  await page.getByRole("button", { name: rewardIds[0], exact: true }).click();
  await page.getByText(metadata.couponCode, { exact: true }).waitFor();
  await page.getByText(/Minimum purchase: 50/).waitFor();
  await page.getByRole("button", { name: "Close detail" }).click();
  await page.getByText(metadata.couponCode, { exact: true }).waitFor({ state: "hidden" });
}

async function verifyDirectory(context, workspace, projectId) {
  const { expect } = createRequire(join(root, "apps/api/package.json"))("playwright/test");
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    const path = `${origins.app}/${workspace}/${projectId}/participants?directory=native`;
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.goto(path);
      await page.locator(`html.${colorScheme}`).waitFor({ state: "attached" });
      const email = page.locator('input[name="email"]');
      const apply = page.getByRole("button", { name: "Apply filters", exact: true });
      const summary = page.locator("summary").filter({ hasText: "Columns" });
      await summary.waitFor();
      if (await email.isHidden()) {
        await summary.press("Enter");
        await page.getByRole("button", { name: "Reset columns" }).click();
        await summary.press("Escape");
      }
      await email.fill("directory@example.test");
      await apply.press("Enter");
      const remove = page.getByRole("button", { name: "Remove filter: Email" });
      await remove.waitFor();
      assert.ok(!page.url().includes("example.test"));
      await summary.press("Enter");
      await page.keyboard.press("Tab");
      assert.ok(await summary.locator("..").evaluate(details => details.contains(document.activeElement)));
      const check = page.getByRole("checkbox", { name: "Email", exact: true });
      if (await check.isChecked()) await check.press("Space");
      await check.press("Escape");
      await check.waitFor({ state: "hidden" });
      assert.ok(await summary.evaluate(el => el === document.activeElement));
      assert.ok(await remove.isVisible());
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await remove.press("Enter");
      await remove.waitFor({ state: "hidden" });
      assert.ok(await apply.evaluate(el => el === document.activeElement));
      const sort = page.getByRole("combobox", { name: "Sort by" });
      const before = await sort.inputValue();
      const other = await sort.evaluate(el => [...el.options].find(option => option.value && option.value !== el.value)?.value);
      assert.ok(other);
      await sort.selectOption(other);
      await page.waitForURL(url => url.searchParams.get("order") === other);
      await page.reload();
      await expect(sort).toHaveValue(other);
      await page.getByRole("button", { name: "Reset sort" }).click();
      await page.waitForURL(url => !url.searchParams.has("order"));
      await expect(sort).toHaveValue(before);
      await page.goBack();
      await expect(sort).toHaveValue(other);
      assert.ok(!page.url().includes("example.test"));
    }
  } finally { await page.close(); }
}
