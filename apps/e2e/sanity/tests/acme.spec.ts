import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, type Browser, type Dialog, type Page } from "@playwright/test";
import { coreRequest, demoOwner, withJourney, type JourneyStand } from "../fixtures/journey";

test.setTimeout(1_200_000);
const seed = { projectId: "prj_refref_demo", programId: "prg_refref_demo" };
const money = { amountMinor: "600", netAmountMinor: "600", currency: "USD", currencyExponent: 2 };
const eventual = { timeout: 75_000, intervals: [250, 500, 1000] };
const plans = { basic: "999", pro: "2999", enterprise: "9999" };
type Plan = keyof typeof plans;
type Program = typeof seed;
type Shopper = { id: string; participantId: string; link: string };
type Account = { name: string; email: string; password: string };
type RecordId = { id: string };
type Delivery = RecordId & { subjectId: string; eventType: string; eventId: string; lastStatusCode: number };

function account(name: string) {
  return { name, email: `shop-${randomUUID()}@example.test`, password: randomUUID() };
}

// Each page has an empty, independent browser context. The store, merchant
// Console and other shopper never share cookies, even on localhost.
async function demo(browser: Browser, kind: "native" | "storage", exercise: (stand: JourneyStand,
  page: Page, newPage: () => Promise<Page>) => Promise<void>) {
  await withJourney("demo", kind, async stand => {
    const pages: Page[] = [];
    async function newPage() {
      const page = await browser.newPage({ locale: "en-US", serviceWorkers: "block" });
      pages.push(page);
      return page;
    }
    try { await exercise(stand, await newPage(), newPage); }
    finally { await Promise.all(pages.map(page => page.close())); }
  });
}

// Private /v1 reads use only the demo key held in the admitted Node worker.
async function read(stand: JourneyStand, path: string, projectId = seed.projectId) {
  const url = new URL(`${stand.origins.api}/v1/${path}`);
  url.searchParams.set("projectId", projectId);
  const response = await fetch(url, { headers: { "x-api-key": demoOwner().apiKey },
    redirect: "error", signal: AbortSignal.timeout(10_000) });
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.success).toBe(true);
  return result;
}

async function storeForm(page: Page, user: Account, action: "signup" | "login", status: number) {
  const field = (name: string) => page.getByTestId(`acme-${action}-${name}`);
  if (action === "signup") await field("name").fill(user.name);
  await field("email").fill(user.email);
  await field("password").fill(user.password);
  const url = new URL(`/api/${action}`, page.url()).href;
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === url && r.request().method() === "POST"), field("submit").click(),
  ]);
  expect(response.status()).toBe(status);
  if (status >= 400) {
    expect(await response.headerValue("set-cookie")).toBeNull();
    await expect(field("error")).toBeVisible();
    if (status === 401) await expect(field("error")).toHaveText("Invalid email or password");
    if (status === 400 && action === "signup") await expect(field("error")).toContainText("already exists");
    return;
  }
  const dashboard = page.getByTestId("acme-dashboard-content");
  await expect(dashboard.getByRole("heading")).toHaveText(`Welcome, ${user.name}!`);
  await expect(dashboard).toContainText(user.email);
  const me = await page.request.get(new URL("/api/me", url).href, { maxRedirects: 0 });
  expect(me.status()).toBe(200);
  const { user: created } = await me.json();
  expect(created).toMatchObject({ email: user.email, name: user.name, id: expect.any(String) });
  await expect(dashboard).toContainText(created.id);
  return created.id as string;
}

async function widget(page: Page, stand: JourneyStand, action: () => Promise<string>, program = seed): Promise<Shopper> {
  const { store, api, refer } = stand.origins;
  const [tokenResponse, initResponse, id] = await Promise.all([
    page.waitForResponse(`${store}/api/refref/token`),
    page.waitForResponse(r => r.url() === `${api}/v1/widget/init` && r.request().method() === "POST"), action(),
  ]);
  expect([tokenResponse.status(), initResponse.status()]).toEqual([200, 200]);
  const { token } = await tokenResponse.json();
  expect((await initResponse.request().headerValue("authorization")) === `Bearer ${token}`).toBe(true);
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  expect(claims).toMatchObject({ sub: id, participantKind: "individual", aud: "refref-widget",
    programId: program.programId, scope: "widget:read" });
  expect(claims.exp - claims.iat).toBe(900);
  expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
  expect("email" in claims || "name" in claims).toBe(false);
  const init = await initResponse.json();
  expect(init).toMatchObject({ projectId: program.projectId, programId: program.programId, status: "enrolled" });
  const { participantId } = init;
  const profile = (await read(stand, `participants/${participantId}`, program.projectId)).data;
  expect(profile.participant).toMatchObject({ id: participantId, externalId: id, kind: "individual", email: null, name: null });
  expect(profile.enrollments).toContainEqual(expect.objectContaining({ id: init.enrollmentId,
    participantId, programId: program.programId }));
  const codes = profile.refCodes.filter((row: Program) => row.programId === program.programId);
  expect(codes).toHaveLength(1);
  const { code, id: refCodeId } = codes[0];
  expect(code).toMatch(/^[a-z0-9]{10}$/);
  const link = `${refer}/${code}`;
  expect(init.referralLinks).toEqual([{ refCodeId, refCode: code, url: link }]);
  await page.getByTestId("refref-widget-trigger").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(el => {
    const root = el.getRootNode();
    return root instanceof ShadowRoot && root.mode === "open";
  })).toBe(true);
  await expect(dialog.getByLabel("Your referral link")).toHaveValue(link);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  return { id, participantId, link };
}

async function register(page: Page, stand: JourneyStand, user = account("Shopper"), program = seed) {
  return widget(page, stand, async () => {
    const id = await storeForm(page, user, "signup", 201);
    if (!id) throw new Error("Missing store identity");
    return id;
  }, program);
}

async function loginConsole(page: Page, stand: JourneyStand) {
  const { auth, app } = stand.origins;
  const { email, password, workspaceId } = demoOwner();
  await page.goto(`${app}/`);
  await page.waitForURL(url => url.origin === auth && url.pathname === "/sign-in");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL(`${app}/${workspaceId}/projects`);
  await expect(page.getByRole("button", { name: "Create Project" })).toBeVisible();
  return `/apps/v1/workspaces/${workspaceId}/projects`;
}

// The seeded Project remains a control. Provision through the authenticated
// Console API; only the stand can replace the one-process ACME environment.
async function provision(consolePage: Page, stand: JourneyStand, storage: boolean, rateBps = 2000) {
  const projects = await loginConsole(consolePage, stand);
  const project = await coreRequest(consolePage, stand, projects, { name: "ACME", url: stand.origins.store });
  const projectId = project.id;
  expect(projectId).not.toBe(seed.projectId);
  const root = `${projects}/${projectId}`;
  const post = (path: string, data: object) => coreRequest(consolePage, stand, root + path, data);
  if (storage) await post("/custom-units", { key: "storage_mb", name: "MB of storage" });
  async function program(rateBps: number, bonus: boolean) {
    const created = await post("/programs", { name: "ACME referrals", kind: "referral",
      landingPageUrl: `${stand.origins.store}/signup`, rules: [
        { name: "Demo sale reward", eventType: "purchase", beneficiaryRole: "referrer", purpose: "primary",
          terms: { benefitKind: "cash", calculation: "percentage", rateBps, durationMode: "lifetime", changeNote: "Sale" } },
        ...(bonus ? [{ name: "Storage", eventType: "purchase", beneficiaryRole: "referrer", purpose: "bonus",
          terms: { benefitKind: "custom", calculation: "fixed_quantity", quantity: 500, unitKey: "storage_mb",
            durationMode: "lifetime", changeNote: "Storage" } }] : []),
      ] });
    expect(await post(`/programs/${created.id}/publish`, {})).toMatchObject({ id: created.id, status: "active" });
    return created.id as string;
  }
  const otherProgram = await program(1000, false);
  const programId = await program(rateBps, storage);
  expect(programId).not.toBe(otherProgram);
  const endpoint = storage ? await post("/webhooks", { url: "http://acme:3003/refref/webhook",
    eventTypes: ["reward.earned", "reward.voided"], fulfillmentMode: "on_delivery" }) : undefined;
  // Rotate before delivery: the real worker must send the new signature
  // alongside the previous one, which this freshly configured receiver has.
  if (storage) {
    const next = await post(`/webhooks/${endpoint.id}/rotate-secret`, {});
    expect(Boolean(next.secret) && next.secret !== endpoint.secret).toBe(true);
  }
  const key = await coreRequest(consolePage, stand, "/api/auth/refref/api-keys", {
    organizationId: demoOwner().workspaceId, configId: "live", preset: "integration", name: "Store server", projectIds: [projectId],
  });
  const restarted = await stand.journey("restart", { service: "acme", projectId, programId,
    apiKey: key.key, clientSecret: project.clientSecret, ...(storage && { webhookSecret: endpoint.secret }) });
  expect(restarted.services).toEqual(["acme"]);
  expect(restarted.fresh).toBe(true);
  return { projectId, programId, root, endpoint, otherProgram };
}

async function storePost(page: Page, stand: JourneyStand, path: string, data: object, status: number) {
  const response = await page.request.post(`${stand.origins.store}/api/${path}`, { data, maxRedirects: 0 });
  expect(response.status()).toBe(status);
  if (status >= 400) expect(response.headers()["set-cookie"]).toBeUndefined();
  return response;
}

test("storeSession: incomplete signup cannot log in, retry completes one identity and logout invalidates it", async ({ browser }) => {
  await demo(browser, "native", async (stand, page) => {
    const { store } = stand.origins;
    const user = account("First");
    await page.goto(store);
    await expect(page).toHaveURL(`${store}/signup`);
    for (const route of ["dashboard", "purchase", "login"]) {
      await page.goto(`${store}/${route}`);
      await expect(page).toHaveURL(`${store}/login`);
    }
    await expect(page.getByRole("heading", { name: "ACME Login" })).toBeVisible();
    for (const field of ["email", "password", "submit"])
      await expect(page.getByTestId(`acme-login-${field}`)).toBeVisible();
    await storeForm(page, user, "login", 401);
    expect((await page.request.get(`${store}/api/me`)).status()).toBe(401);
    await page.goto(`${store}/signup`);
    await stand.journey("fault", { target: "signup-intake", phase: "before-accept" });
    try { await storeForm(page, user, "signup", 503); }
    finally { await stand.journey("release", { target: "signup-intake" }); }
    const wrong = { ...user, password: randomUUID() };
    await storeForm(page, wrong, "signup", 401);
    await page.goto(`${store}/login`);
    await storeForm(page, wrong, "login", 401);
    await storeForm(page, user, "login", 409);
    await storePost(page, stand, "purchase", { planId: "pro", requestId: randomUUID() }, 401);
    for (const path of ["me", "refref/token"]) expect((await page.request.get(`${store}/api/${path}`)).status()).toBe(401);
    await page.goto(`${store}/signup`);
    const first = await register(page, stand, user);
    const session = (await page.context().cookies(store)).find(c => c.name === "session")!;
    expect(session.httpOnly && session.sameSite === "Lax").toBe(true);
    expect(Math.abs(session.expires - Date.now() / 1000 - 86400)).toBeLessThan(30);
    await page.goto(`${store}/signup`);
    await storeForm(page, { ...wrong, name: "Impostor" }, "signup", 401);
    await storeForm(page, { ...user, name: "Impostor" }, "signup", 400);
    await page.goto(`${store}/dashboard`);
    await expect(page.getByRole("heading", { name: `Welcome, ${user.name}!` })).toBeVisible();
    await page.getByTestId("acme-logout-button").click();
    await expect(page).toHaveURL(`${store}/login`);
    await expect(page.getByTestId("refref-widget-trigger")).toHaveCount(0);
    const replay = await fetch(`${store}/api/me`, { headers: { cookie: `session=${session.value}` },
      redirect: "error", signal: AbortSignal.timeout(5000) });
    expect(replay.status).toBe(401);
    await replay.body?.cancel();
    await storeForm(page, wrong, "login", 401);
    const loggedIn = await widget(page, stand, async () => (await storeForm(page, user, "login", 200))!);
    expect(loggedIn).toEqual(first);
    await page.getByTestId("purchase-link").click();
    await expect(page.getByTestId("purchase-pro")).toBeVisible();
    let captures = 0;
    page.on("request", request => {
      if (request.url() === `${stand.origins.api}/v1/capture`) captures++;
    });
    await page.goto(first.link);
    await expect(page.getByRole("checkbox", { name: /use my referral link/i })).not.toBeChecked();
    const second = await register(page, stand, account("Second"));
    expect(second.link).not.toBe(first.link);
    expect(captures).toBe(0);
    expect((await page.context().cookies(store)).some(c => c.name === "refref_handle")).toBe(false);
    await expect.poll(async () => (await read(stand, `events?participantId=${second.participantId}`)).data, eventual)
      .toMatchObject([{ type: "signup", processingState: "complete" }]);
    expect((await read(stand, "referrals")).data).toEqual([]);
    await page.goBack();
    await page.getByTestId("back-to-dashboard").click();
    await expect(page.getByTestId("acme-dashboard-content")).toContainText(second.id);
    await page.getByTestId("refref-widget-trigger").click();
    await expect(page.getByRole("dialog").getByLabel("Your referral link")).toHaveValue(second.link);
    expect((await read(stand, "purchases")).data).toEqual([]);
    expect((await read(stand, `events?participantId=${first.participantId}`)).data).toMatchObject([{ type: "signup" }]);
  });
});

test("demoReset: old configuration routes cannot change a session, a new process has a different program", async ({ browser }) => {
  await demo(browser, "native", async (stand, page, newPage) => {
    const { store } = stand.origins;
    await page.goto(`${store}/signup`);
    const old = account("Previous");
    const shopper = await register(page, stand, old);
    for (const path of ["configure", "reset"]) {
      const response = await fetch(`${store}/api/test/${path}`, { method: "POST", redirect: "error",
        headers: { "content-type": "application/json", cookie: "refref_project_id=foreign; refref_program_id=foreign" },
        body: JSON.stringify({ projectId: "foreign", programId: "foreign" }), signal: AbortSignal.timeout(5000) });
      expect(response.status).toBe(404);
      await response.body?.cancel();
    }
    expect(await widget(page, stand, async () => { await page.reload(); return shopper.id; })).toEqual(shopper);
    const target = await provision(await newPage(), stand, false);
    expect((await page.request.get(`${store}/api/me`)).status()).toBe(401);
    const fresh = await newPage();
    await fresh.goto(`${store}/login`);
    await storeForm(fresh, old, "login", 401);
    await fresh.goto(`${store}/signup`);
    const replacement = await register(fresh, stand, account("Next process"), target);
    expect(replacement.id).not.toBe(shopper.id);
    expect(replacement.link).not.toBe(shopper.link);
  });
});

async function buy(page: Page, stand: JourneyStand, planId: Plan, fail = false) {
  const { store } = stand.origins;
  const button = page.getByTestId(`purchase-${planId}`);
  let confirmation: string | undefined;
  const confirm = async (alert: Dialog) => {
    confirmation = alert.message();
    await alert.accept();
  };
  page.once("dialog", confirm);
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === `${store}/api/purchase` && r.request().method() === "POST", { timeout: 40_000 }),
    button.click(),
  ]);
  const { requestId } = response.request().postDataJSON();
  expect(response.request().postDataJSON()).toEqual({ planId, requestId });
  expect(response.status()).toBe(fail ? 503 : 200);
  const result = await response.json();
  if (fail) {
    await expect(page.getByRole("alert")).toContainText("Purchase not confirmed");
    await expect(button).toHaveText("Retry purchase");
    await expect(page).toHaveURL(`${store}/purchase`);
    page.off("dialog", confirm);
    expect(confirmation).toBeUndefined();
    await expect(page.getByTestId("purchase-basic")).toBeDisabled();
  } else {
    expect(result).toMatchObject({ success: true, invoiceId: `acme-invoice:${requestId}`, eventId: expect.any(String),
      amountMinor: plans[planId], currency: "USD" });
    await expect(page.getByTestId("acme-dashboard-content")).toBeVisible();
    expect(confirmation).toBe(`Successfully purchased ${planId[0]!.toUpperCase()}${planId.slice(1)} Plan!`);
  }
  return { requestId, ...result };
}

test("planPrices: exact displayed and billed prices, no browser-supplied amount", async ({ browser }) => {
  await demo(browser, "native", async (stand, page) => {
    await page.goto(`${stand.origins.store}/signup`);
    const shopper = await register(page, stand);
    await page.getByTestId("purchase-link").click();
    for (const data of [{ planId: "pro", amount: 29.991 }, { planId: "unknown" }, { planId: 29.991 }])
      await storePost(page, stand, "purchase", { ...data, requestId: randomUUID() }, 400);
    await expect(page.getByText("$29.991/mo", { exact: true })).toHaveCount(0);
    expect((await read(stand, "purchases")).data).toEqual([]);
    for (const [plan, price] of [["basic", "9.99"], ["pro", "29.99"], ["enterprise", "99.99"]] as const) {
      if (plan !== "basic") await page.getByTestId("purchase-link").click();
      await expect(page.getByTestId(`product-${plan}`).locator("p")).toHaveText(`$${price}/mo`);
      const receipt = await buy(page, stand, plan);
      await expect(page.getByTestId("acme-dashboard-content")).toContainText(shopper.id);
      expect((await read(stand, "purchases")).data).toContainEqual(expect.objectContaining({ eventId: receipt.eventId,
        paidAmountMinor: plans[plan], currency: "USD", externalResourceId: receipt.invoiceId }));
    }
    expect((await read(stand, "purchases")).data).toHaveLength(3);
  });
});

async function billing(stand: JourneyStand, shopper: Shopper, invoices: string[], projectId = seed.projectId) {
  const rows = (await read(stand, "purchases", projectId)).data;
  expect(rows).toHaveLength(invoices.length);
  for (const invoice of invoices) expect(rows).toContainEqual(expect.objectContaining({
    externalResourceId: invoice, participantId: shopper.participantId, paidAmountMinor: "2999", currency: "USD",
  }));
  expect(new Set(rows.map((p: RecordId) => p.id)).size).toBe(invoices.length);
  const { data: events } = await read(stand, `events?participantId=${shopper.participantId}`, projectId);
  const signups = events.filter((event: { type: string }) => event.type === "signup");
  expect(signups).toMatchObject([{ sourceEventId: `signup:${shopper.id}`, actorParticipantId: shopper.participantId }]);
  expect(events).toHaveLength(1 + invoices.length);
  // Paid-history evidence and subscription facts have no public read route.
  const proof = await stand.journey("inspect", { view: "billing", projectId, participantId: shopper.participantId });
  expect(proof.contactFields).toBe(0);
  expect(proof.starts).toEqual([{ kind: "subscription.started", externalSubscriptionId: `acme-sub:${shopper.id}:pro` }]);
  expect(proof.history).toHaveLength(invoices.length);
  for (const [index, invoice] of invoices.entries()) {
    const purchase = rows.find((row: { externalResourceId: string }) => row.externalResourceId === invoice);
    expect(purchase.subscriptionId).toBeTruthy();
    expect(purchase.subscriptionId).toBe(rows[0].subscriptionId);
    expect(proof.history[index]).toMatchObject({ sourceEvidenceId: `history:${invoice}`, complete: true,
      from: signups[0].occurredAt, through: purchase.paidAt, invoiceIds: invoices.slice(0, index + 1) });
  }
}

test("retryIntake: lost signup and paid-history responses, parallel replay and renewal", async ({ browser }) => {
  await demo(browser, "native", async (stand, page, newPage) => {
    const user = account("Renewal");
    await page.goto(`${stand.origins.store}/signup`);
    await stand.journey("fault", { target: "signup-intake", phase: "drop-response" });
    try { await storeForm(page, user, "signup", 503); }
    finally { await stand.journey("release", { target: "signup-intake" }); }
    const prior = (await read(stand, "events")).data;
    expect(prior).toMatchObject([{ type: "signup" }]);
    const shopper = await register(page, stand, user);
    expect((await read(stand, "events")).data).toMatchObject([{ id: prior[0].id, occurredAt: prior[0].occurredAt }]);
    await page.getByTestId("purchase-link").click();
    await stand.journey("fault", { target: "paid-history", phase: "drop-response" });
    let pending;
    try { pending = await buy(page, stand, "pro", true); }
    finally { await stand.journey("release", { target: "paid-history" }); }
    expect((await read(stand, "purchases")).data).toMatchObject([{ externalResourceId: `acme-invoice:${pending.requestId}` }]);
    const order = { planId: "pro", requestId: pending.requestId };
    await page.reload();
    const [receipt, duplicate] = await Promise.all([buy(page, stand, "pro"), storePost(page, stand, "purchase", order, 200)]);
    expect(receipt.requestId).toBe(order.requestId);
    expect(await duplicate.json()).toMatchObject({ eventId: receipt.eventId, invoiceId: receipt.invoiceId });
    await storePost(page, stand, "purchase", { ...order, planId: "basic" }, 409);
    const stranger = await newPage();
    await stranger.goto(`${stand.origins.store}/signup`);
    await register(stranger, stand);
    await storePost(stranger, stand, "purchase", order, 409);
    await page.getByTestId("purchase-link").click();
    const next = await buy(page, stand, "pro");
    expect(next.requestId).not.toBe(order.requestId);
    await billing(stand, shopper, [receipt.invoiceId, next.invoiceId]);
  });
});

async function referral(stand: JourneyStand, program: Program, sender: Page, buyer: Page) {
  const { store, api } = stand.origins;
  await sender.goto(`${store}/signup`);
  const referrer = await register(sender, stand, account("Referrer"), program);
  await sender.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: store });
  await sender.bringToFront();
  await sender.getByTestId("refref-widget-trigger").click();
  const dialog = sender.getByRole("dialog");
  await dialog.getByRole("button", { name: "Copy link" }).click();
  await expect(dialog.locator('p[aria-live="polite"]').filter({ hasText: "Copied" })).toHaveText("Copied");
  const copied = await sender.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(referrer.link);
  expect(await buyer.context().cookies()).toEqual([]);
  const [redirect, landing] = await Promise.all([buyer.waitForResponse(copied), buyer.goto(copied)]);
  expect([redirect.status(), landing?.status()]).toEqual([307, 200]);
  const location = new URL(redirect.headers().location!);
  expect(landing?.url()).toBe(location.href);
  expect(`${location.origin}${location.pathname}`).toBe(`${store}/signup`);
  expect([...location.searchParams.keys()]).toEqual(["refref_handoff"]);
  expect(location.searchParams.get("refref_handoff")).toBeTruthy();
  const permission = buyer.getByRole("checkbox", { name: /use my referral link/i });
  await expect(permission).not.toBeChecked();
  await expect(buyer).toHaveURL(location.href);
  expect((await buyer.context().cookies(store)).some(c => c.name === "refref_handle")).toBe(false);
  await permission.check();
  const [capture, signup, referee] = await Promise.all([
    buyer.waitForResponse(r => r.url() === `${api}/v1/capture` && r.request().method() === "POST")
      .then(async response => ({ response, body: await response.json() })),
    buyer.waitForRequest(r => r.url() === `${store}/api/signup` && r.method() === "POST"),
    register(buyer, stand, account("Buyer"), program),
    buyer.waitForURL(`${store}/signup`),
  ]);
  expect(capture.response.status()).toBe(200);
  expect(capture.response.request().postDataJSON()).toEqual({ handoffToken: location.searchParams.get("refref_handoff") });
  const { handle } = capture.body;
  expect(Boolean(handle)).toBe(true);
  expect((await signup.headerValue("cookie"))?.split("; ").includes(`refref_handle=${handle}`)).toBe(true);
  expect(signup.postDataJSON().referralConsent).toBe(true);
  expect(await signup.headerValue("referer")).toBeNull();
  expect((await buyer.context().cookies(store)).some(c => c.name === "refref_handle")).toBe(false);
  expect(referee.participantId).not.toBe(referrer.participantId);
  const reloaded = await widget(buyer, stand, async () => { await buyer.reload(); return referee.id; }, program);
  expect(reloaded).toEqual(referee);
  const query = (path: string) => read(stand, path, program.projectId);
  await expect.poll(async () => (await query("referrals")).data, eventual).toMatchObject([{
    programId: program.programId, referrerParticipantId: referrer.participantId, refereeParticipantId: referee.participantId,
  }]);
  const { data: events } = await query(`events?participantId=${referee.participantId}`);
  expect(events).toMatchObject([{ type: "signup", sourceEventId: `signup:${referee.id}`, processingState: "complete" }]);
  const [link] = (await query("referrals")).data;
  expect(link.bindingEventId).toBe(events[0].id);
  expect((await query("purchases")).data).toEqual([]);
  expect((await query("rewards")).rewards).toEqual([]);
  return { referrer, referee, referralId: link.id as string, signupEventId: events[0].id as string };
}

async function widgetRewards(page: Page, stand: JourneyStand) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === `${stand.origins.api}/v1/widget/rewards` && r.request().method() === "GET"),
    page.reload(),
  ]);
  expect(response.status()).toBe(200);
  await page.getByTestId("refref-widget-trigger").click();
  await page.getByRole("dialog").getByRole("tab", { name: /^Rewards/ }).click();
  return response.json();
}

test("nativeJourney: copied shadow link, signup, paid invoice and USD 6.00 in API, Console and Widget", async ({ browser }) => {
  await demo(browser, "native", async (stand, sender, newPage) => {
    // Make a wrong-project selector fail even though all display names match.
    const controlPage = await newPage();
    const control = await provision(controlPage, stand, false, 1000);
    const controlBuyer = await newPage();
    const other = await referral(stand, control, await newPage(), controlBuyer);
    await controlBuyer.getByTestId("purchase-link").click();
    const otherPurchase = await buy(controlBuyer, stand, "pro");
    const controlRewards = async () => (await read(stand, "rewards", control.projectId)).rewards;
    await expect.poll(controlRewards, eventual).toMatchObject([{ projectId: control.projectId, programId: control.programId,
      eventId: otherPurchase.eventId, money: { netAmountMinor: "300", currency: "USD" },
      beneficiary: { participantId: other.referrer.participantId } }]);
    const [controlReward] = await controlRewards();
    const operator = await newPage();
    const program = await provision(operator, stand, false);
    const { projectId, programId, root } = program;
    expect(projectId).not.toBe(control.projectId);
    const buyer = await newPage();
    const { referrer, referee, referralId, signupEventId } = await referral(stand, program, sender, buyer);
    const before = await widgetRewards(sender, stand);
    expect(before.summary).toMatchObject({ referralCount: 1, rewardCount: 0 });
    await expect(sender.getByRole("dialog").getByRole("listitem")).toContainText("No reward yet");

    const path = `/${demoOwner().workspaceId}/${projectId}`;
    const row = (id: string) => operator.locator(`tr[data-row-id="${id}"]`);
    const nav = async (label: string, route: string) => {
      await operator.getByRole("link", { name: label, exact: true }).and(operator.locator(`a[href="${path}/${route}"]`)).click();
      await operator.waitForURL(stand.origins.app + path + "/" + route);
    };
    await operator.reload();
    await operator.locator(`a[href="${path}/home"]`).click();
    await nav("Customers", "participants");
    for (const customer of [referrer, referee]) {
      await expect(row(customer.participantId).locator(`a[href="${path}/participants/${customer.participantId}"]`)).toContainText(customer.id);
    }
    await nav("Referrals", "referrals");
    await expect(row(referralId)).toContainText(referrer.id);
    await expect(row(referralId)).toContainText(referee.id);
    await expect(row(referralId)).toContainText(/Signed up/i);
    await nav("Rewards", "rewards");
    await expect(operator.getByText("No rewards yet", { exact: true })).toBeVisible();

    await buyer.getByTestId("purchase-link").click();
    const purchase = await buy(buyer, stand, "pro");
    await billing(stand, referee, [purchase.invoiceId], projectId);
    const rewards = async () => (await read(stand, "rewards", projectId)).rewards;
    await expect.poll(rewards, eventual).toMatchObject([{ projectId, programId, eventId: purchase.eventId, money,
      beneficiaryRole: "referrer", beneficiary: { externalId: referrer.id, participantId: referrer.participantId } }]);
    const [reward] = await rewards();
    const rules = await coreRequest(operator, stand, `${root}/programs/${programId}/benefit-rules`);
    expect(rules).toMatchObject([{ id: reward.ruleId, name: "Demo sale reward", eventType: "purchase" }]);
    const terms = await coreRequest(operator, stand, `${root}/benefit-rules/${reward.ruleId}/terms`);
    expect(terms).toMatchObject([{ id: reward.termsVersionId, rateBps: 2000, durationMode: "lifetime" }]);
    expect((await read(stand, `rewards?programId=${program.otherProgram}`, projectId)).rewards).toEqual([]);
    for (const list of ["participants", "events", "referrals", "purchases"]) expect((await read(stand, list)).data).toEqual([]);
    expect((await read(stand, "rewards")).rewards).toEqual([]);

    await operator.reload();
    await nav("Developers", "developers");
    await operator.getByRole("tab", { name: "Event log" }).click();
    for (const [type, id] of [["signup", signupEventId], ["purchase", purchase.eventId]] as const) {
      await expect(row(id).getByText(type, { exact: true })).toBeVisible();
      await expect(row(id)).toContainText(referee.id);
      await row(id).getByRole("button", { name: "Expand row" }).click();
      await expect(operator.getByText(id, { exact: true })).toBeVisible();
    }
    await nav("Referrals", "referrals");
    await expect(row(referralId)).toContainText("Purchased");
    await expect(row(referralId)).toContainText("$29.99");
    await nav("Rewards", "rewards");
    const rewardRow = row(reward.id);
    await expect(rewardRow).toContainText(referrer.id);
    await expect(rewardRow).toContainText("$6.00");
    await rewardRow.getByRole("button", { name: "Expand row" }).click();
    const detail = operator.locator(`tr[data-row-id="${reward.id}"] + tr`);
    await expect(detail).toContainText("Demo sale reward");
    await expect(detail).toContainText("$29.99 paid");
    await expect(detail).toContainText("Net amount");
    await expect(detail).toContainText("$6.00");
    await rewardRow.locator(`a[href="${path}/participants/${referrer.participantId}"]`).click();
    await operator.goBack();
    await operator.reload();
    await expect(rewardRow.getByRole("button", { name: "Expand row" })).toBeEnabled();
    await expect(rewardRow).toContainText("$6.00");
    const after = await widgetRewards(sender, stand);
    expect(after.items).toMatchObject([{ id: reward.id, referralId, role: "referrer", money }]);
    expect(after.summary).toMatchObject({ referralCount: 1, rewardCount: 1 });
    await expect(sender.getByRole("dialog").getByRole("listitem")).toContainText("$6.00 cash");
    await controlPage.goto(`${stand.origins.app}/${demoOwner().workspaceId}/${control.projectId}/home`);
    await controlPage.getByRole("link", { name: "Rewards", exact: true }).click();
    await expect(controlPage.locator(`tr[data-row-id="${controlReward.id}"]`)).toContainText("$3.00");
    await expect(controlPage.locator(`tr[data-row-id="${reward.id}"]`)).toHaveCount(0);
  });
});

async function signedPost(stand: JourneyStand, secret: string, id: string, raw: string, skew = 0, tamper = false) {
  const timestamp = Math.floor(Date.now() / 1000) + skew;
  const signature = (key: Buffer) => createHmac("sha256", key).update(`${id}.${timestamp}.${raw}`).digest("base64");
  const current = signature(Buffer.from(secret.slice("whsec_".length), "base64"));
  const stale = signature(Buffer.from(randomUUID()));
  const response = await fetch(`${stand.origins.store}/refref/webhook`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(timestamp),
      "webhook-signature": `v1,${stale} v1,${current}` },
    body: tamper ? raw + " " : raw,
  });
  await response.body?.cancel();
  return response.status;
}

for (const name of ["deliveryRoundTrip", "voidRetry"] as const) {
  test(`${name}: ACME storage, real webhook worker and fulfillment ledger`, async ({ browser }) => {
    await demo(browser, "storage", async (stand, sender, newPage) => {
      const operator = await newPage();
      const receiver = `${stand.origins.store}/refref/webhook`;
      const unconfigured = await sender.request.post(receiver, { data: {}, maxRedirects: 0 });
      expect(unconfigured.status()).toBe(503);
      const program = await provision(operator, stand, true);
      const { projectId, programId, root, endpoint } = program;
      const buyer = await newPage();
      const { referrer, referee } = await referral(stand, program, sender, buyer);
      const storage = async (amount: number) => {
        await sender.reload();
        await expect(sender.getByTestId("acme-bonus-storage")).toHaveText(`${amount} MB`);
      };
      await storage(0);
      await buyer.getByTestId("purchase-link").click();
      const purchase = await buy(buyer, stand, "pro");
      const rewards = async () => (await read(stand, "rewards", projectId)).rewards;
      await expect.poll(rewards, eventual).toHaveLength(2);
      const rows = await rewards();
      const grant = rows.find((r: { benefitKind: string }) => r.benefitKind === "custom");
      const cash = rows.find((r: { benefitKind: string }) => r.benefitKind === "cash");
      expect(grant).toMatchObject({ projectId, programId, eventId: purchase.eventId, beneficiary: { externalId: referrer.id },
        custom: { quantity: 500, unitKey: "storage_mb" } });
      expect(cash).toMatchObject({ eventId: purchase.eventId, money, fulfillment: null });
      const deliveries = `${root}/webhook-deliveries`;
      const dispatch = async (id: string, eventType: string): Promise<Delivery | undefined> => {
        const list: Delivery[] = await coreRequest(operator, stand, `${deliveries}?endpointId=${endpoint.id}`);
        return list.find(item => item.subjectId === id && item.eventType === eventType);
      };
      const earned = () => dispatch(grant.id, "reward.earned");
      await expect.poll(earned, eventual).toMatchObject({ lastStatusCode: 204, state: "succeeded" });
      await expect.poll(() => dispatch(cash.id, "reward.earned"), eventual).toMatchObject({ lastStatusCode: 202, state: "succeeded" });
      const accepted = (await earned())!;
      const envelope = async (id: string) => {
        const { events } = await read(stand, "webhook-events", projectId);
        return events.find((e: RecordId) => e.id === id);
      };
      const original = await envelope(accepted.eventId);
      expect(original.data.reward.id).toBe(grant.id);
      const send = (data: object, skew = 0, tamper = false) => signedPost(stand, endpoint.secret, original.id,
        JSON.stringify(data), skew, tamper);
      const ledger = () => stand.journey("inspect", { view: "fulfillment", projectId, rewardIds: [grant.id, cash.id] });
      await expect(buyer.getByTestId("acme-bonus-storage")).toHaveText("0 MB");
      await storage(500);
      expect((await ledger()).grantedRewardIds).toEqual([grant.id]);
      expect(await rewards()).toContainEqual(expect.objectContaining({ id: grant.id, fulfillmentStatus: "fulfilled",
        fulfillment: expect.objectContaining({ actor: "webhook" }) }));
      if (name === "deliveryRoundTrip") {
        await coreRequest(operator, stand, `${deliveries}/${accepted.id}/resend`, {});
        await expect.poll(() => coreRequest(operator, stand, `${deliveries}/${accepted.id}/attempts`), eventual)
          .toMatchObject([{ statusCode: 204 }, { statusCode: 204 }]);
        expect(await send(original, 0, true)).toBe(401);
        expect(await signedPost(stand, endpoint.secret, original.id, "{invalid")).toBe(400);
        for (const offset of [-301, -300, 300, 301]) {
          // Align with the start of a real second; the verifier uses integer seconds.
          await delay(1005 - Date.now() % 1000);
          expect(await send(original, offset)).toBe(Math.abs(offset) === 300 ? 204 : 401);
        }
        expect(await send({ ...original, projectId: seed.projectId })).toBe(403);
        expect(await send({ ...original, id: randomUUID() })).toBe(400);
        expect(await send({ ...original, data: {} })).toBe(400);
        const reward = original.data.reward;
        const variant = (patch: object) => ({ ...original, data: { reward: { ...reward, id: randomUUID(), ...patch } } });
        expect(await send(variant({ projectId: seed.projectId }))).toBe(403);
        expect(await send(variant({ programId: program.otherProgram }))).toBe(403);
        expect(await send(variant({ beneficiary: { ...reward.beneficiary, participantId: referee.participantId } }))).toBe(400);
        expect(await send(variant({ id: grant.id, custom: { ...reward.custom, customUnitId: randomUUID() } }))).toBe(400);
        expect(await send(variant({ custom: { ...reward.custom, quantity: -500 } }))).toBe(400);
        expect(await send(variant({ beneficiary: { ...reward.beneficiary, externalId: randomUUID() } }))).toBe(404);
        expect(await send(variant({ beneficiary: { ...reward.beneficiary, kind: "group" } }))).toBe(202);
        await storage(500);
        expect((await ledger()).grantedRewardIds).toEqual([grant.id]);
        expect(await rewards()).toContainEqual(expect.objectContaining({ id: cash.id, fulfillment: null }));
        return;
      }

      const voidPath = `${root}/rewards/${grant.id}/void`;
      const voidBody = { operationKey: randomUUID(), reasonCode: "fraud", reason: "Duplicate test account" };
      const revoked = () => dispatch(grant.id, "reward.voided");
      await stand.journey("fault", { target: "revocation", phase: "before-accept" });
      try {
        await coreRequest(operator, stand, voidPath, voidBody);
        await expect.poll(revoked, eventual).toMatchObject({ state: "pending", lastStatusCode: 502 });
        await storage(500);
        expect((await ledger()).revokedRewardIds).toEqual([]);
        expect(await rewards()).toContainEqual(expect.objectContaining({ id: grant.id, fulfillmentStatus: "revocation_pending" }));
        const pending = await envelope((await revoked())!.eventId);
        pending.data.reward.beneficiary = { participantId: referee.participantId, externalId: referee.id, kind: "individual" };
        expect(await signedPost(stand, endpoint.secret, pending.id, JSON.stringify(pending))).toBe(400);
      } finally { await stand.journey("release", { target: "revocation" }); }
      // Wait through the worker's own backoff; neither resend nor SQL advances it.
      await expect.poll(revoked, eventual).toMatchObject({ state: "succeeded", lastStatusCode: 204 });
      const completed = (await revoked())!;
      const attempts = await coreRequest(operator, stand, `${deliveries}/${completed.id}/attempts`);
      expect(attempts.map((a: { statusCode: number }) => a.statusCode)).toEqual([204, 502]);
      await coreRequest(operator, stand, voidPath, voidBody);
      const voided = await envelope(completed.eventId);
      const revoke = (data: object) => signedPost(stand, endpoint.secret, voided.id, JSON.stringify(data));
      expect(await revoke({ ...voided, projectId: seed.projectId })).toBe(403);
      expect(await revoke({ ...voided, data: { reward: { ...voided.data.reward, projectId: seed.projectId } } })).toBe(403);
      expect(await revoke({ ...voided, data: { reward: { ...voided.data.reward, void: null } } })).toBe(400);
      expect(await revoke(voided)).toBe(204);
      expect(await send(original)).toBe(202);
      const future = randomUUID();
      voided.data.reward.id = future;
      expect(await signedPost(stand, endpoint.secret, voided.id, JSON.stringify(voided))).toBe(204);
      original.data.reward.id = future;
      expect(await send(original)).toBe(202);
      await storage(0);
      expect(await ledger()).toMatchObject({ grantedRewardIds: [grant.id], revokedRewardIds: [grant.id] });
      expect(await rewards()).toContainEqual(expect.objectContaining({ id: grant.id, fulfillmentStatus: "revoked",
        revocation: expect.objectContaining({ actor: "api" }) }));
    });
  });
}
