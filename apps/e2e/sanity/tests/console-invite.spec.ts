import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { expect, test, type Page } from "@playwright/test";

interface Stand {
  origins: { app: string; auth: string; core: string; partner: string };
  readMail(to: string): Promise<{ to: string; html: string }>;
  trace(): Promise<unknown>;
}
const { withIsolation } = createRequire(import.meta.url)("../../../../scripts/isolation.mjs");
test.use({ locale: "en-US" });

async function register(page: Page, stand: Stand) {
  const { auth, core } = stand.origins;
  const api = `${core}/api/auth/`;
  const email = `invite-${randomUUID()}@example.test`, password = randomUUID();
  const headers = { origin: auth };
  const signup = await page.request.post(api + "sign-up/email", { headers,
    data: { email, password, name: "Console member", callbackURL: `${auth}/callback` } });
  expect(signup.status()).toBe(200);
  const mail = await stand.readMail(email);
  const url = new URL(/href="([^"]+)"/.exec(mail.html)![1]!.replaceAll("&amp;", "&"));
  expect([mail.to, url.origin, url.pathname]).toEqual([email, auth, "/verify-email"]);
  const verify = await page.request.get(api + "verify-email", { headers, params: { token: url.searchParams.get("token")! } });
  expect(verify.ok()).toBe(true);
  const list = await page.request.get(api + "organization/list", { headers });
  const [workspace] = await list.json();
  expect(workspace.id).toBeTruthy();
  return { email, password, workspaceId: workspace.id };
}

for (const enabled of [false, true]) {
  test(`consoleInvite: real Auth return and opt-in (${enabled ? "on" : "off"})`, async ({ browser }) => {
    test.setTimeout(800_000);
    await withIsolation({ project: `invite-${randomUUID()}`, mail: "smtp", webhook: false, profile: "signup",
      ...(enabled && { consoleInvite: true }) }, async (stand: Stand) => {
      const { app, core, auth, partner } = stand.origins;
      const page = await browser.newPage({ locale: "en-US" });
      const requests: unknown[] = [], violations: string[] = [];
      const invite = page.getByRole("button", { name: "Invite friends", exact: true });
      const link = page.getByLabel("Your referral link", { exact: true });
      const stored = async () => (await page.context().cookies(app)).find(cookie => cookie.name === "refref-refcode");
      page.on("request", request => {
        const url = new URL(request.url());
        if (!([app, core, auth].includes(url.origin)) || request.headers().authorization) violations.push(url.origin);
        if (url.pathname.endsWith("/console-invite") && request.method() === "POST") {
          if (url.origin !== core || url.search) violations.push("unexpected invite endpoint");
          requests.push(request.postDataJSON());
        }
      });
      async function signOut() {
        const response = await page.request.post(`${core}/api/auth/sign-out`, { headers: { origin: app }, data: {} });
        expect(response.ok()).toBe(true);
      }
      async function signIn(account: { email: string; password: string; workspaceId: string }, query = "") {
        await page.goto(`${app}/${query}`);
        await page.waitForURL(url => url.origin === auth && url.pathname === "/sign-in");
        await page.locator('input[type="email"]').fill(account.email);
        await page.locator('input[type="password"]').fill(account.password);
        await page.locator('button[type="submit"]').filter({ hasText: /sign in/i }).click();
        await page.waitForURL(url => url.origin === app && url.pathname === `/${account.workspaceId}/projects`);
        await expect(page.getByRole("button", { name: "Create Project" })).toBeVisible();
      }
      try {
        const first = await register(page, stand);
        await page.goto(`${app}/${first.workspaceId}/projects`);
        await expect(page.getByRole("button", { name: "Create Project" })).toBeVisible();
        expect(requests).toEqual([]);
        expect(await stored()).toBeUndefined();
        if (!enabled) {
          await expect(invite).toHaveCount(0);
        } else {
          await invite.press("Enter");
          await expect(link).toBeVisible();
          const original = await link.inputValue();
          expect(new URL(original).origin).toBe(partner);
          expect(new URL(original).pathname).toMatch(/^\/r\/[a-z0-9]{3,32}$/);
          const refcode = new URL(original).pathname.slice(3);
          await page.keyboard.press("Escape");
          await expect(invite).toBeFocused();
          await page.getByRole("button", { name: /Console member/ }).click();
          await page.getByRole("menuitem", { name: "Sign out" }).click();
          await page.waitForURL(url => url.origin === auth && url.pathname === "/sign-in");
          await expect(link).toHaveCount(0);
          const next = await register(page, stand);
          await signOut();
          await signIn(next, `?refcode=${refcode}`);
          expect(await stored()).toBeUndefined();
          await expect(link).toHaveCount(0);
          expect(requests).toEqual([{}]);
          await invite.click();
          await expect(link).toBeVisible();
          expect(await link.inputValue()).not.toBe(original);
          expect(requests).toEqual([{}, { refcode }]);
          expect(await stored()).toMatchObject({ value: refcode, path: "/", sameSite: "Lax", secure: true });
          await signOut();
          await signIn(first);
          await expect(link).toHaveCount(0);
          await invite.click();
          await expect(link).toHaveValue(original);
        }
        expect(violations).toEqual([]);
        await stand.trace();
      } finally { await page.close(); }
    });
  });
}
