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
test("methodMatrix smtpRoundTrip: private relay verification works in a clean browser", async () => {
  await withIsolation({ project: `identity-${randomUUID()}`, profile: "signup", mail: "smtp", webhook: false }, async (stand) => {
    const { auth, core, app } = stand.origins;
    for (const origin of [auth, core, app]) {
      const url = new URL(origin);
      assert.ok(url.protocol === "https:" && url.origin === origin && url.hostname.endsWith(".test"));
    }
    assert.ok(new X509Certificate(await readFile(stand.caFile)).ca);
    const email = `identity-${randomUUID()}@example.test`;
    const password = randomUUID();
    const browser = await chromium.launch({ headless: true });
    try {
      const signup = await browser.newPage();
      await signup.goto(`${auth}/sign-up`);
      await signup.locator('input[name="name"]').fill("Independent account");
      await signup.locator('input[name="email"]').fill(email);
      await signup.locator('input[name="password"]').fill(password);
      const confirmation = signup.locator('input[name="confirmPassword"]');
      if (await confirmation.count()) await confirmation.fill(password);
      await signup.locator('form button[type="submit"]').click();
      await signup.waitForURL((url) => url.origin === auth && url.pathname === "/check-email");
      await signup.close();
      const message = await stand.readMail(email);
      assert.ok(message.to === email && !/<(?:img|link|script|iframe)\b|url\s*\(|@import/i.test(message.html));
      const href = /href="([^"]+)"/.exec(message.html)?.[1]?.replaceAll("&amp;", "&");
      assert.ok(href);
      const link = new URL(href);
      assert.ok(link.origin === auth && link.pathname === "/verify-email" && link.searchParams.has("token"));
      const verify = await browser.newPage();
      const verified = verify.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.origin === core && url.pathname === "/api/auth/verify-email" && response.request().method() === "GET";
      });
      await verify.goto(link.href);
      assert.ok((await verified).ok());
      await verify.close();
      const login = await browser.newPage();
      await login.goto(`${auth}/sign-in`);
      await login.locator('input[name="email"]').fill(email);
      await login.locator('input[name="password"]').fill(password);
      await login.locator('form button[type="submit"]').click();
      await login.waitForURL((url) => url.origin === app);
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
});
