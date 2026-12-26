import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { withIsolation } from "../../../scripts/isolation.mjs";

// P02 provides the disposable local Chromium trust store, SMTP inbox and
// independently observed network boundary. Never relax browser TLS checks.
const { chromium } = createRequire(new URL("../../api/package.json", import.meta.url))("playwright");

test("methodMatrix: neither the private SPA nor the server permits registration", async () => {
  await withIsolation({ project: `closed-${randomUUID()}`, mail: "smtp", webhook: false }, async stand => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const { auth, core } = stand.origins;
      await page.goto(`${auth}/sign-up`);
      await page.waitForURL(url => url.origin === auth && url.pathname === "/sign-in");
      assert.equal(await page.locator('input[name="name"]').count(), 0);
      const denied = await page.request.post(`${core}/api/auth/sign-up/email`, {
        headers: { origin: auth }, data: { name: "Blocked", password: randomUUID(), email: `${randomUUID()}@example.test` },
      });
      assert.equal(denied.status(), 400);
      assert.equal(denied.headers()["set-cookie"], undefined);
    } finally {
      await browser.close();
    }
  });
});
// Run credentialed requests inside Chromium so the actual origin, CORS, TLS
// trust store and cookies are those of this page, not a Node HTTP client.
function request(page, url, data) {
  return page.evaluate(async ({ url, data }) => {
    const response = await fetch(url, {
      credentials: "include", redirect: "error", cache: "no-store",
      ...(data && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
    });
    if (response.status !== 200) throw new Error(`Unexpected HTTP ${response.status}`);
    return response.json();
  }, { url, data });
}

async function action(stand, email, path) {
  const message = await stand.readMail(email);
  assert.ok(message.to === email && !/<(?:img|link|script|iframe)\b|url\s*\(|@import/i.test(message.html));
  const href = /href="([^"]+)"/.exec(message.html)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(href);
  const link = new URL(href);
  assert.ok(link.origin === stand.origins.auth && link.pathname === path && !link.username && !link.password);
  return link;
}

const session = (page, core) => request(page, `${core}/api/auth/get-session`);
const organizations = (page, core) => request(page, `${core}/api/auth/organization/list`);
const submit = page => page.locator('form button[type="submit"]').click();

async function fillPassword(page, password) {
  await page.locator('input[name="password"]').fill(password);
  const confirmation = page.locator('input[name="confirmPassword"]');
  if (await confirmation.count()) await confirmation.fill(password);
}

async function confirm(page, core, link) {
  assert.ok(link.searchParams.get("token"));
  const [response] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === core && url.pathname === "/api/auth/verify-email" &&
        url.searchParams.get("token") === link.searchParams.get("token") && response.request().method() === "GET";
    }),
    page.goto(link.href, { waitUntil: "domcontentloaded" }),
  ]);
  assert.equal(await response.finished(), null);
  return response.status();
}

// The owner is a separate, normally registered person. No fixture cookie,
// direct database writes, or owner privileges in the browser under test.
async function withOwner(run) {
  await withIsolation({ project: `identity-${randomUUID()}`, profile: "signup", mail: "smtp", webhook: false }, async stand => {
    const { auth, core, app } = stand.origins;
    for (const origin of [auth, core, app]) {
      const url = new URL(origin);
      assert.ok(url.protocol === "https:" && url.origin === origin && url.hostname.endsWith(".test"));
    }
    assert.ok(new X509Certificate(await readFile(stand.caFile)).ca);
    const browser = await chromium.launch({ headless: true });
    try {
      const owner = await browser.newPage();
      await owner.goto(`${auth}/check-email`);
      const email = `owner-${randomUUID()}@example.test`;
      await request(owner, `${core}/api/auth/sign-up/email`, {
        email, password: randomUUID(), name: "Workspace owner", callbackURL: `${auth}/callback`,
      });
      const link = await action(stand, email, "/verify-email");
      const token = link.searchParams.get("token");
      assert.ok(token);
      await request(owner, `${core}/api/auth/verify-email?token=${encodeURIComponent(token)}`);
      const [workspace] = await organizations(owner, core);
      assert.ok(workspace?.id);
      await run(browser, stand, owner, workspace.id);
      const { attempts } = await stand.trace();
      assert.ok(attempts.some((attempt) => attempt.port === stand.smtpPort && attempt.verdict === "allowed"));
      assert.ok(!attempts.some((attempt) => attempt.destinationClass === "external"));
    } catch {
      // Playwright's call log can include URL queries and field contents.
      throw new Error("Isolated account mail flow failed");
    } finally {
      await browser.close();
    }
  });
}

test("methodMatrix smtpRoundTrip checkedReturn: confirmation signs in only its browser at the live program URL", async () => {
  await withOwner(async (browser, stand, owner, workspaceId) => {
    const { auth, core, app } = stand.origins;
    const projects = `${core}/apps/v1/workspaces/${workspaceId}/projects`;
    const { id: projectId, environment } = await request(owner, projects, { name: "Browser verification", url: app });
    assert.equal(environment, "live");
    const programs = `${projects}/${projectId}/programs`;
    const { id } = await request(owner, programs, {
      name: "Verification return", landingPageUrl: `${app}/`,
      rules: [{
        eventType: "signup", beneficiaryRole: "referrer", purpose: "primary", name: "Signup credit",
        terms: { benefitKind: "credit", calculation: "fixed", fixedAmountMinor: "1000",
          currency: "USD", currencyExponent: 2, changeNote: "Initial terms" },
      }],
    });
    assert.match(id, /^[\w-]{1,200}$/);
    assert.equal((await request(owner, `${programs}/${id}/publish`, {})).status, "active");
    const program = `${app}/participant-portal/join/${id}`;
    const search = new URLSearchParams({ redirectTo: program });
    const email = `identity-${randomUUID()}@example.test`;
    const password = randomUUID();
    // browser.newPage() creates a fresh browser context for each page.
    const signup = await browser.newPage();
    await signup.goto(`${auth}/sign-up?${search}`);
    await signup.locator('input[name="name"]').fill("Independent account");
    await signup.locator('input[name="email"]').fill(email);
    await fillPassword(signup, password);
    const [created] = await Promise.all([
      signup.waitForResponse(r => r.url() === `${core}/api/auth/sign-up/email` && r.request().method() === "POST"),
      submit(signup),
    ]);
    assert.equal(created.status(), 200);
    const { user } = await created.json();
    assert.ok(user.id && user.email === email && user.emailVerified === false);
    await signup.waitForURL(url => url.origin === auth && url.pathname === "/check-email");
    assert.equal(await session(signup, core), null);
    const link = await action(stand, email, "/verify-email");
    assert.deepEqual(link.searchParams.getAll("callbackURL"), [
      `${auth}/callback?redirectTo=${Buffer.from(program).toString("base64url")}`,
    ]);

    const verify = await browser.newPage();
    await verify.goto(`${auth}/check-email`);
    assert.equal(await session(verify, core), null);
    const [document, status] = await Promise.all([
      verify.waitForResponse(r => r.request().isNavigationRequest() && r.url() === program),
      confirm(verify, core, link),
    ]);
    assert.equal(status, 200);
    assert.ok(document.ok());
    await verify.waitForURL(program);
    const verified = await session(verify, core);
    assert.ok(verified.session.id && verified.user.id === user.id && verified.user.email === email && verified.user.emailVerified);
    assert.equal(verify.url(), program);
    assert.deepEqual(await organizations(verify, core), []);
    assert.equal(await session(signup, core), null);

    // Reopening the link may be idempotent, but must never authenticate a
    // second context. Read its cookies via a stable tab during the redirect.
    const replayContext = await browser.newContext();
    const observer = await replayContext.newPage();
    await observer.goto(`${auth}/check-email`);
    const replay = await replayContext.newPage();
    assert.ok([200, 400, 401, 403].includes(await confirm(replay, core, link)));
    assert.equal(await session(observer, core), null);

    const login = await browser.newPage();
    await login.goto(`${auth}/sign-in?${search}`);
    assert.equal(await session(login, core), null);
    await login.locator('input[name="email"]').fill(email);
    await fillPassword(login, password);
    await submit(login);
    await login.waitForURL(program);
    const again = await session(login, core);
    assert.equal(login.url(), program);
    assert.ok(again.user.id === user.id && again.user.email === email && again.user.emailVerified);
    assert.ok(again.session.id && again.session.id !== verified.session.id);
  });
});

test("inviteLifecycle cleanReset: verification and recovery return to a pending card; only Accept joins the team", async () => {
  await withOwner(async (browser, stand, owner, organizationId) => {
    const { auth, core, app } = stand.origins;
    const email = `recipient-${randomUUID()}@example.test`;
    const { id } = await request(owner, `${core}/api/auth/organization/invite-member`, {
      organizationId, email, role: "member",
    });
    assert.ok(id);
    const path = `/accept-invitation/${id}`;
    const invitation = await action(stand, email, path);
    assert.equal(invitation.search, "");
    assert.deepEqual([...new URLSearchParams(invitation.hash.slice(1))], [["email", email]]);
    const signup = await browser.newPage();
    await signup.goto(invitation.href);
    const prefill = signup.locator("#email");
    assert.equal(await prefill.inputValue(), email);
    assert.equal(await prefill.isEditable(), false);
    assert.equal(signup.url(), auth + path);
    await signup.getByRole("button", { name: /Create one/ }).click();
    await signup.locator("#name").fill("Invited person");
    await signup.locator("#password").fill(randomUUID());
    await submit(signup);
    await signup.getByText("Check your email", { exact: true }).waitFor();
    assert.equal(await session(signup, core), null);

    const pending = async page => {
      const accept = page.getByRole("button", { name: "Accept", exact: true });
      await accept.waitFor();
      assert.equal(page.url(), auth + path);
      const current = await session(page, core);
      assert.ok(current.user.emailVerified && current.user.email === email);
      assert.ok(!(await organizations(page, core)).some(row => row.id === organizationId));
      return accept;
    };
    const verify = await browser.newPage();
    const verification = await action(stand, email, "/verify-email");
    assert.deepEqual(verification.searchParams.getAll("callbackURL"), [auth + path]);
    assert.equal(await confirm(verify, core, verification), 200);
    await pending(verify);

    const forgot = await browser.newPage();
    await forgot.goto(auth + path);
    await forgot.getByRole("link", { name: "Forgot password?" }).click();
    await forgot.locator('input[name="email"]').fill(email);
    await submit(forgot);
    await forgot.waitForURL(url => url.origin === auth && url.pathname === "/reset-link-sent");
    const reset = await action(stand, email, "/reset-password");
    assert.deepEqual(reset.searchParams.getAll("redirectTo"), [path]);
    assert.ok(reset.searchParams.get("token"));
    const login = await browser.newPage();
    await login.goto(reset.href);
    const password = randomUUID();
    await fillPassword(login, password);
    await submit(login);
    await login.waitForURL(url => url.origin === auth && url.pathname === "/sign-in");
    assert.deepEqual([...new URL(login.url()).searchParams], [["redirectTo", path]]);
    assert.equal(await session(login, core), null);
    assert.equal(await session(verify, core), null);
    await login.locator('input[name="email"]').fill(email);
    await fillPassword(login, password);
    await submit(login);
    const accept = await pending(login);
    await accept.click();
    await login.waitForURL(url => url.origin === app);
    let listRequests = 0;
    login.on("request", r => {
      const url = new URL(r.url());
      if (url.origin === core && url.pathname === "/api/auth/organization/list-invitations") listRequests++;
    });
    await login.goto(`${app}/${organizationId}/settings/members`);
    await login.getByRole("row").filter({ hasText: email }).waitFor();
    assert.equal((await session(login, core)).session.activeOrganizationId, organizationId);
    assert.equal(await login.getByRole("heading", { name: /invitations/i }).count(), 0);
    assert.equal(listRequests, 0);
  });
});
