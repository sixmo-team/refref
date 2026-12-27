import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";

interface AccountStand {
  origins: { auth: string; core: string };
  readMail(to: string): Promise<{ to: string; html: string }>;
}

// Run through real TLS, CORS, cookies, mail verification and the VM's independent
// packet monitor. No session seeding, trust bypass, interception or external mail.
export async function request(page: Page, url: string, data?: object) {
  return page.evaluate(async ({ url, data }) => {
    const response = await fetch(url, { credentials: "include", redirect: "error", cache: "no-store",
      ...(data && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) }) });
    if (!response.ok) throw new Error(`Account request failed: ${response.status}`);
    return response.json();
  }, { url, data });
}

export async function signup(stand: AccountStand, page: Page, callbackURL: string) {
  const { auth, core } = stand.origins;
  const api = `${core}/api/auth/`;
  const email = `account-${randomUUID()}@example.test`;
  const password = randomUUID();
  await page.goto(`${auth}/check-email`);
  const form = { email, password, name: "Private account", callbackURL };
  await request(page, api + "sign-up/email", form);
  const mail = await stand.readMail(email);
  const link = /href="([^"]+)"/.exec(mail.html)?.[1]?.replaceAll("&amp;", "&");
  if (!link || mail.to !== email) throw new Error("Missing verification mail");
  const target = new URL(link);
  const token = target.searchParams.get("token");
  if (target.origin !== auth || target.pathname !== "/verify-email" || !token)
    throw new Error("Wrong verification target");
  await request(page, api + "verify-email?token=" + encodeURIComponent(token));
  const session = await request(page, api + "get-session");
  expect(session.user.emailVerified).toBe(true);
  return form;
}
