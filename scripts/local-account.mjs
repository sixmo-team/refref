import assert from "node:assert/strict";

export async function register(browser, stand, email, password) {
  const page = await browser.newPage();
  const { app, auth, core } = stand.origins;
  await page.goto(`${auth}/sign-up?${new URLSearchParams({ redirectTo: `${app}/` })}`);
  await page.locator('input[name="name"]').fill("Local owner");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  const confirm = page.locator('input[name="confirmPassword"]');
  if (await confirm.count()) await confirm.fill(password);
  const [signup] = await Promise.all([
    page.waitForResponse(r => r.url() === `${core}/api/auth/sign-up/email` && r.request().method() === "POST"),
    page.locator('form button[type="submit"]').click(),
  ]);
  const { user } = await signup.json();
  assert.ok(signup.ok() && user.id && user.email === email && !user.emailVerified);
  await page.waitForURL(url => url.origin === auth && url.pathname === "/check-email");
  const { html } = await stand.readMail(email);
  const link = new URL(/href="([^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&"));
  assert.ok(link.origin === auth && link.pathname === "/verify-email" && link.searchParams.get("token") && !link.username && !link.password);
  const [verification] = await Promise.all([
    page.waitForResponse(r => {
      const url = new URL(r.url());
      return url.origin === core && url.pathname === "/api/auth/verify-email" && r.request().method() === "GET" &&
        url.searchParams.get("token") === link.searchParams.get("token");
    }),
    page.goto(link.href, { waitUntil: "domcontentloaded" }),
  ]);
  assert.ok(verification.ok());
  await page.close();
  return user.id;
}

export async function session(page, core) {
  return page.evaluate(async url => {
    const response = await fetch(url, { credentials: "include", redirect: "error", cache: "no-store" });
    if (!response.ok) throw new Error("Session lookup failed");
    const { user, session } = await response.json();
    return { id: user.id, verified: user.emailVerified, session: session.id };
  }, `${core}/api/auth/get-session`);
}
