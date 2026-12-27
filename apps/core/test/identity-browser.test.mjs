import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { action, organizations, request, programReturn, invitationRecovery, personalSettings, leaveWorkspace, switchPerson } from "./identity-journey.mjs";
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
  await withOwner(programReturn);
});

test("inviteLifecycle cleanReset: verification and recovery return to a pending card; only Accept joins the team", async () => {
  await withOwner(invitationRecovery);
});

test("profileImage: save and clear, invalid invitation alert and a clean sign-out between people", async () => {
  await withOwner(switchPerson);
});

test("accountWithoutWorkspace: direct settings, theme, name and password recovery stay personal", async () => {
  await withOwner(personalSettings);
});

test("teamScope: either visible Leave action drops the role without querying any disabled team or invitation API", async () => {
  await withOwner(leaveWorkspace);
});
