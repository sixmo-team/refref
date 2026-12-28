import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Run credentialed requests inside Chromium so the actual origin, CORS, TLS
// trust store and cookies are those of this page, not a Node HTTP client.
export function request(page, url, data) {
  return page.evaluate(async ({ url, data }) => {
    const response = await fetch(url, {
      credentials: "include", redirect: "error", cache: "no-store",
      ...(data && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
    });
    if (response.status !== 200) throw new Error(`Unexpected HTTP ${response.status}`);
    return response.json();
  }, { url, data });
}

export async function action(stand, email, path) {
  const message = await stand.readMail(email);
  assert.ok(message.to === email && !/<(?:img|link|script|iframe)\b|url\s*\(|@import/i.test(message.html));
  const href = /href="([^"]+)"/.exec(message.html)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(href);
  const link = new URL(href);
  assert.ok(link.origin === stand.origins.auth && link.pathname === path && !link.username && !link.password);
  return link;
}

const session = (page, core) => request(page, `${core}/api/auth/get-session`);
export const organizations = (page, core) => request(page, `${core}/api/auth/organization/list`);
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

export async function programReturn(browser, stand, owner, workspaceId) {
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
  const callback = `${auth}/callback?redirectTo=${Buffer.from(program).toString("base64url")}`;
  assert.deepEqual(link.searchParams.getAll("callbackURL"), [callback]);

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
  const [signedIn] = await Promise.all([
    login.waitForResponse(r => r.url() === `${core}/api/auth/sign-in/email` && r.request().method() === "POST"),
    submit(login),
  ]);
  assert.equal(signedIn.status(), 200);
  assert.equal(signedIn.headers().location, callback);
  await login.waitForURL(program);
  const again = await session(login, core);
  assert.equal(login.url(), program);
  assert.ok(again.user.id === user.id && again.user.email === email && again.user.emailVerified);
  assert.ok(again.session.id && again.session.id !== verified.session.id);
}

export async function invitationRecovery(browser, stand, owner, organizationId) {
  const { auth, core, app } = stand.origins;
  const email = `recipient-${randomUUID()}@example.test`;
  const { id } = await request(owner, `${core}/api/auth/organization/invite-member`, {
    organizationId, email, role: "member",
  });
  assert.ok(id);
  const path = `/accept-invitation/${id}`;
  const invitation = await action(stand, email, path);
  await owner.goto(`${app}/${organizationId}/settings/members`);
  const row = owner.getByRole("row").filter({ hasText: email });
  const inviter = (await session(owner, core)).user.name;
  await row.getByText(`Invited by ${inviter}`, { exact: true }).waitFor();
  const expires = await row.locator("time[datetime]").getAttribute("datetime");
  assert.ok(expires && Number.isFinite(Date.parse(expires)));
  await row.getByRole("button", { name: /resend/i }).waitFor();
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
}

const avatarFile = {
  name: "portrait.png", mimeType: "image/png",
  buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
};

// Exercise the real file input, local conversion, Core write and both avatar renderers.
async function profileImage(page, stand) {
  const { app, core } = stand.origins;
  const profile = `${app}/settings/account/profile`;
  await page.goto(profile);
  const [workspace] = await organizations(page, core);
  const projects = `${app}/${workspace.id}/projects`;
  const name = page.locator("#name");
  const original = (await session(page, core)).user.name;
  const form = page.locator("form").filter({ has: name });
  const update = async action => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === `${core}/api/auth/update-user` && r.request().method() === "POST"),
      action(),
    ]);
    assert.equal(response.status(), 200);
    await response.finished();
  };
  const rename = async value => {
    await name.fill(value);
    await update(() => form.locator('button[type="submit"]').click());
  };
  await rename("Owner portrait");
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#name")?.value === "Owner portrait");
  const file = form.locator('input[type="file"]');
  await update(() => file.setInputFiles(avatarFile));
  await page.reload();
  const image = (await session(page, core)).user.image;
  assert.ok(/^data:image\/(png|jpeg|webp);base64,/.test(image));
  const photo = 'img[src^="data:image/"]';
  await form.locator(photo).waitFor();
  await page.goto(projects);
  const menu = page.getByRole("button", { name: /Owner portrait/ });
  await menu.locator(photo).waitFor();
  assert.ok(await menu.locator(photo).getAttribute("src") === image);
  await page.goto(profile);
  await form.locator(photo).waitFor();
  await form.getByRole("button", { name: "Change avatar" }).click();
  await update(() => page.getByRole("menuitem", { name: "Delete avatar" }).click());
  await page.reload();
  await name.waitFor();
  assert.equal((await session(page, core)).user.image, null);
  assert.equal(await form.locator(photo).count(), 0);
  await rename(original);
  await page.goto(projects);
  const restored = page.getByRole("button").filter({ hasText: original });
  await restored.waitFor();
  assert.equal(await restored.locator(photo).count(), 0);
  return image;
}

export async function switchPerson(_browser, stand, owner, workspaceId) {
  const { app, core, auth } = stand.origins;
  const original = (await session(owner, core)).user.name;
  const image = await profileImage(owner, stand);
  await workspaceLogo(owner, stand, workspaceId);
  const invalid = `ivt_${randomUUID()}`;
  let exposed = false;
  owner.on("console", message => { exposed ||= message.text().includes(invalid); });
  owner.on("pageerror", error => { exposed ||= error.message.includes(invalid); });
  await owner.goto(`${auth}/accept-invitation/${invalid}`);
  const alert = owner.getByRole("alert").filter({ hasText: /has expired/ });
  await alert.waitFor();
  assert.ok(!(await alert.innerText()).includes(invalid));
  assert.equal(exposed, false);
  const profile = `${app}/settings/account/profile`;
  await request(owner, `${core}/api/auth/update-user`, { image });
  await owner.goto(`${app}/${workspaceId}/projects`);
  const actor = owner.getByRole("button", { name: original });
  await actor.locator('img[src^="data:image/"]').waitFor();
  await actor.click();
  await owner.getByRole("menuitem", { name: "Sign out" }).click();
  await owner.waitForURL(url => url.origin === auth && url.pathname === "/sign-in");
  assert.equal(await request(owner, `${core}/api/auth/get-session`), null);
  const email = `${randomUUID()}@example.test`;
  await request(owner, `${core}/api/auth/sign-up/email`, { name: "New person", email, password: randomUUID() });
  const token = (await action(stand, email, "/verify-email")).searchParams.get("token");
  await request(owner, `${core}/api/auth/verify-email?token=${encodeURIComponent(token)}`);
  await owner.addInitScript(({ image, original }) => {
    new MutationObserver(() => {
      if (document.body?.textContent?.includes(original) || [...document.images].some(img => img.src === image))
        window.oldProfileSeen = true;
    }).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  }, { image, original });
  await owner.goto(profile);
  await owner.waitForFunction(() => document.querySelector("#name")?.value === "New person");
  assert.equal(await owner.locator('form img[src^="data:image/"]').count(), 0);
  assert.equal(await owner.evaluate(() => Boolean(window.oldProfileSeen)), false);
}

export async function personalSettings(browser, stand) {
  const { app, core, auth } = stand.origins;
  const person = await browser.newPage();
  const email = `${randomUUID()}@example.test`;
  const password = randomUUID();
  await person.goto(`${auth}/check-email`);
  await request(person, `${core}/api/auth/sign-up/email`, {
    name: "Participant", email, password, callbackURL: `${app}/participant-portal`,
  });
  const token = (await action(stand, email, "/verify-email")).searchParams.get("token");
  await request(person, `${core}/api/auth/verify-email?token=${encodeURIComponent(token)}`);
  const profile = `${app}/settings/account/profile`;
  await person.goto(`${auth}/sign-in?redirectTo=${encodeURIComponent(profile)}`);
  await person.waitForURL(profile);
  const name = person.locator("#name");
  await name.fill("Participant corrected");
  const [saved] = await Promise.all([
    person.waitForResponse(r => r.url() === `${core}/api/auth/update-user` && r.request().method() === "POST"),
    person.locator("form").filter({ has: name }).locator('button[type="submit"]').click(),
  ]);
  assert.equal(saved.status(), 200);
  await person.reload();
  await person.waitForFunction(() => document.querySelector("#name")?.value === "Participant corrected");
  await person.getByRole("link", { name: "Back to partner portal" }).waitFor();
  const links = await person.locator("a").evaluateAll(anchors => anchors.map(a => a.getAttribute("href")));
  assert.ok(!links.some(path => /(?:null|undefined|\/)\/settings|\/settings\/(members|api-keys|general)/.test(path)));
  assert.deepEqual(await organizations(person, core), []);
  await person.goto(`${app}/settings/account/appearance`);
  const theme = person.getByRole("button", { name: /^(system|dark|light)$/i }).first();
  await theme.click();
  await person.getByRole("menuitem", { name: "Dark" }).click();
  await person.locator("html.dark").waitFor({ state: "attached" });
  await person.reload();
  await person.locator("html.dark").waitFor({ state: "attached" });
  await person.getByRole("button", { name: /^dark$/i }).first().waitFor();
  const observer = await browser.newPage();
  await observer.goto(`${auth}/check-email`);
  await request(observer, `${core}/api/auth/sign-in/email`, { email, password });
  await person.goto(`${app}/settings/account/security`);
  const next = randomUUID();
  for (const [current, expected] of [[randomUUID(), 400], [password, 200]]) {
    await person.locator("#current-password").fill(current);
    await person.locator("#new-password").fill(next);
    const [response] = await Promise.all([
      person.waitForResponse(r => r.url() === `${core}/api/auth/change-password` && r.request().method() === "POST"),
      person.locator('form button[type="submit"]').click(),
    ]);
    assert.equal(response.status(), expected);
    const session = await request(observer, `${core}/api/auth/get-session`);
    if (expected === 200) assert.equal(session, null);
    else assert.ok(session.user.email === email);
  }
  assert.ok((await request(person, `${core}/api/auth/get-session`)).user.email === email);
  assert.deepEqual(await organizations(person, core), []);
}

export async function leaveWorkspace(browser, stand, owner, organizationId) {
  const { app, core, auth } = stand.origins;
  const person = await browser.newPage();
  const email = `${randomUUID()}@example.test`;
  await person.goto(`${auth}/check-email`);
  await request(person, `${core}/api/auth/sign-up/email`, {
    name: "Ordinary member", email, password: randomUUID(), callbackURL: `${auth}/callback`,
  });
  const token = (await action(stand, email, "/verify-email")).searchParams.get("token");
  await request(person, `${core}/api/auth/verify-email?token=${encodeURIComponent(token)}`);
  const [personal] = await organizations(person, core);
  const unexpected = [];
  person.on("request", req => {
    const { pathname, origin } = new URL(req.url());
    if (origin === core && /^\/api\/auth\/(?:refref\/invitations|organization\/(?:list-invitations|[^/]*team))/.test(pathname))
      unexpected.push(pathname);
  });
  const leave = { name: "Leave Workspace", exact: true };
  for (const source of ["row", "card"]) {
    const { id } = await request(owner, `${core}/api/auth/organization/invite-member`, {
      organizationId, email, role: "member",
    });
    await request(person, `${core}/api/auth/organization/accept-invitation`, { invitationId: id });
    await person.goto(`${app}/${organizationId}/settings/members`);
    const row = person.getByRole("row").filter({ hasText: email });
    await row.waitFor();
    assert.equal(await person.getByRole("button", { name: /(?:create|add|new) (?:a )?team/i }).count(), 0);
    assert.equal(await person.getByRole("button", leave).count(), 2);
    const trigger = source === "row" ? row.getByRole("button", leave) : person.getByRole("button", leave).last();
    await trigger.click();
    const [response] = await Promise.all([
      person.waitForResponse(r => r.url() === `${core}/apps/v1/workspaces/${organizationId}/leave` && r.request().method() === "POST"),
      person.getByRole("alertdialog").getByRole("button", leave).click(),
    ]);
    assert.equal(response.status(), 200);
    await person.waitForURL(url => url.origin === app && url.pathname.startsWith(`/${personal.id}`));
    assert.deepEqual((await organizations(person, core)).map(w => w.id), [personal.id]);
    assert.deepEqual(unexpected, []);
  }
}

async function workspaceLogo(page, stand, workspaceId) {
  const { app, core } = stand.origins;
  await page.goto(`${app}/${workspaceId}/settings/general`);
  const form = page.locator("form").filter({ has: page.locator('input[autocomplete="organization"]') });
  const change = form.getByRole("button", { name: "Change logo" });
  const update = async action => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === `${core}/api/auth/organization/update` && r.request().method() === "POST"),
      action(),
    ]);
    assert.equal(response.status(), 200);
    await response.finished();
  };
  await change.waitFor();
  await update(() => form.locator('input[type="file"]').setInputFiles(avatarFile));
  await form.locator('img[src^="data:image/"]').waitFor();
  await change.click();
  await update(() => page.getByRole("menuitem", { name: "Delete logo" }).click());
  const workspace = (await organizations(page, core)).find(item => item.id === workspaceId);
  assert.equal(workspace.logo, null);
}
