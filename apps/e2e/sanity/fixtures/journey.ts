import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { get as http, type IncomingMessage } from "node:http";
import { get as https } from "node:https";
import { createRequire } from "node:module";
import { setTimeout as pace } from "node:timers/promises";
import { expect, type Page } from "@playwright/test";

const { withIsolation } = createRequire(import.meta.url)("../../../../scripts/isolation.mjs");
type Profile = "private" | "demo";
type Case = "core" | "classic" | "native" | "storage";
type Action = "inspect" | "fault" | "release" | "restart" | "worker";
type Origins = Record<"app" | "api" | "refer" | "core" | "assets" | "auth" | "store" | "partner" |
  "classic-api" | "classic-assets" | "classic-refer", string>;
export interface JourneyStand {
  project: string;
  lease: string;
  caFile: string;
  origins: Origins;
  journey(action: Action, input: object): Promise<Record<string, any>>;
  readMail(to: string): Promise<{ to: string; html: string }>;
  trace(): Promise<unknown>;
}
interface Pins {
  project: string; lease: string; profile: "signup" | "demo"; journey: Case;
  volume: string; database: string; migrations: string; fixtureId: string; workerEventId: string;
  tree: string; owner?: { email: string; password: string; apiKey: string; workspaceId: string };
}
const active = new AsyncLocalStorage<{ stand: JourneyStand; pins: Pins }>();
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const volumes = new Set<string>();
let admitted: string | undefined;
function requireProof(value: unknown): asserts value {
  if (!value) throw new Error("Unverified journey target or unhealthy service");
}

// Neither an environment flag nor an API URL confers authority over a stand.
function admission() {
  const node = "/opt/refref/bin/node";
  requireProof(process.execPath === node && process.getuid?.() !== 0 && !process.env.NODE_OPTIONS &&
    !process.env.NODE_USE_ENV_PROXY && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" &&
    !process.env.DATABASE_URL && !process.env.POSTGRES_URL && !process.env.PGHOST && !process.env.PGSERVICE);
  const source = "/run/refref-source";
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(line => line.split(" "))
    .filter(row => row[4] === source || row[4]?.startsWith(`${source}/`));
  requireProof(mounts.some(row => row[4] === source) && mounts.every(row => row[5]!.split(",").includes("ro")));
  requireProof(spawnSync(node, ["/opt/refref/scripts/supply.mjs"], {
    cwd: source, env: { PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 600_000,
  }).status === 0);
  const { inputs } = JSON.parse(readFileSync("/admission/report.json", "utf8"));
  for (const path of ["scripts/isolation.mjs", "infra/egress-policy.json", "apps/e2e/playwright.config.ts",
    "apps/core/src/mail.ts", "apps/e2e/sanity/fixtures/journey.ts", "apps/e2e/sanity/fixtures/account.ts",
    ...["acme", "core-journey", "journey-guard", "classic-embed"].map(name => `apps/e2e/sanity/tests/${name}.spec.ts`)]) {
    requireProof(inputs[path] === hash(readFileSync(new URL(`../../../../${path}`, import.meta.url))));
  }
  return hash(JSON.stringify(Object.entries(inputs).sort()));
}

function pinsFor(stand: JourneyStand, journey: Case) {
  const dir = `/run/refref-isolation/${stand.lease}`;
  const file = `${dir}/journey.json`;
  const stat = lstatSync(file);
  requireProof(realpathSync(file) === file && stat.uid === 0 && stat.isFile() && !(stat.mode & 0o027) &&
    stat.size <= 65536 && stand.caFile === `${dir}/ca.pem`);
  const pins: Pins = JSON.parse(readFileSync(file, "utf8"));
  requireProof(pins.lease === stand.lease && pins.project === stand.project && pins.journey === journey &&
    pins.tree === admitted && /^[a-f0-9]{64}$/.test(pins.migrations) && /^[a-f0-9-]{36}$/.test(pins.volume) &&
    /^[a-z][a-z0-9_]{0,62}$/.test(pins.database) && pins.fixtureId && pins.workerEventId);
  requireProof(!volumes.has(pins.volume));
  volumes.add(pins.volume);
  return pins;
}

export function demoOwner() {
  const pins = active.getStore()?.pins;
  requireProof(pins?.profile === "demo" && pins.owner && pins.owner.apiKey.length >= 32 && pins.owner.password &&
    pins.owner.email.endsWith("@refref.invalid") && /^[\w-]+$/.test(pins.owner.workspaceId));
  return pins.owner;
}

// inspect/guard is a read-only projection of the migrator, PG guard row,
// verified user and the worker's decision on this lease's own probe event.
export function checkTarget(profile: Profile, stand: JourneyStand, proof: Record<string, unknown>) {
  const pins = active.getStore()?.pins;
  const demo = profile === "demo";
  requireProof(pins && pins.profile === (demo ? "demo" : "signup") &&
    stand.project === pins.project && stand.lease === pins.lease &&
    (["project", "lease", "journey", "profile", "database", "volume", "migrations", "tree", "fixtureId", "workerEventId"] as const)
      .every(key => proof[key] === pins[key]) && proof.migratorExit === 0 && proof.healthy === true &&
    proof.fixtureVerified === true && proof.workerProcessed === true && proof.readOnly === true &&
    Number.isSafeInteger(proof.users) && Number(proof.users) > 0 && (demo ? proof.demoRows === 1 : proof.demoRows === 0));
  const services = demo ? ["app", "api", "refer", "store", "core", "assets", "auth"]
    : ["app", "api", "refer", "core", "assets", "auth", "partner",
      ...(pins.journey === "classic" ? ["classic-api", "classic-refer", "classic-assets"] : [])];
  requireProof(Object.keys(stand.origins).length === services.length && services.every((key, index) =>
    stand.origins[key as keyof Origins] === (demo ? `http://localhost:${3000 + index}` : `https://${key}.refref.test:4310`)));
}

export async function health(stand: JourneyStand, key: keyof Origins, url: string) {
  requireProof(Object.values(stand.origins).includes(new URL(url).origin));
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  const options = { signal: AbortSignal.timeout(10_000), agent: false as const };
  const req = url.startsWith("https:") ? https(url, { ...options, ca: readFileSync(stand.caFile) }, resolve)
    : http(url, options, resolve);
  req.once("error", reject);
  const response = await promise;
  const type = response.headers["content-type"]?.split(";")[0];
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    requireProof(length <= 8 * 1024 * 1024);
    chunks.push(chunk);
  }
  requireProof(response.statusCode === 200 && length > 0);
  const text = Buffer.concat(chunks).toString();
  if (key === "app" || key === "auth" || key === "store") {
    requireProof(type === "text/html" && (key === "store" ? text.includes("ACME Signup") :
      text.includes('id="root"') && text.includes(key === "auth" ? "Sign in to RefRef" : "Referral Management Platform")));
  } else if (key.endsWith("assets")) {
    requireProof((type === "text/javascript" || type === "application/javascript") && !text.trimStart().startsWith("<"));
  } else {
    requireProof(type === "application/json");
    const result = JSON.parse(text);
    requireProof(key.endsWith("refer") ? result.status === "ok" && result.service === "refer" :
      result.ok === true && (key === "core" ? result.service === "refref-core" :
        result.service === "refref-api" && result.checks.database.ok === true && result.checks.api.ok === true));
  }
}

export async function requireJourney(profile: Profile): Promise<void> {
  const current = active.getStore();
  requireProof(current);
  const { stand } = current;
  checkTarget(profile, stand, await stand.journey("inspect", { view: "guard" }));
  const { origins } = stand;
  for (const key of ["app", "auth", "core", "api", "refer"] as const)
    await health(stand, key, origins[key] + (key === "app" || key === "auth" ? "/" : "/health"));
  for (const bundle of ["widget", "attribution"]) {
    await health(stand, "assets", `${origins.assets}/scripts/${bundle}.js`);
    if (origins["classic-assets"]) await health(stand, "classic-assets", `${origins["classic-assets"]}/${bundle}.v1.js`);
  }
  if (profile === "demo") await health(stand, "store", `${origins.store}/signup`);
  if (current.pins.journey === "classic") {
    await health(stand, "classic-api", `${origins["classic-api"]}/health`);
    await health(stand, "classic-refer", `${origins["classic-refer"]}/health`);
  }
  await stand.trace();
}

export async function withJourney(profile: Profile, journey: Case, exercise: (stand: JourneyStand) => Promise<void>) {
  admitted ??= admission();
  await withIsolation({ project: `journey-${randomUUID()}`, journey, classic: journey === "classic", webhook: false,
    profile: profile === "demo" ? "demo" : "signup", mail: profile === "demo" ? "off" : "smtp" }, async (stand: JourneyStand) => {
    const pins = pinsFor(stand, journey);
    await active.run({ stand, pins }, async () => {
      try {
        await requireJourney(profile);
        await exercise(stand);
        await stand.trace();
      } catch (error) {
        // Do not put an assertion diff, page URL, verification token or a Playwright call log in the report.
        const line = error instanceof Error && error.stack?.match(/(?:journey|[\w-]+\.spec)\.ts:\d+/)?.[0];
        throw new Error(`${profile}/${journey} journey failed${line ? ` at ${line}` : ""}`);
      }
    });
  });
}

// APIRequestContext shares only this page's authenticated session. Never send
// project keys to the browser or forward credentials through a redirect.
export async function coreRequest(page: Page, stand: { origins: Pick<Origins, "app" | "core"> }, path: string, data?: object) {
  const { app, core } = stand.origins;
  requireProof(path.startsWith("/api/auth/") || path.startsWith("/apps/v1/workspaces/"));
  const response = await page.request.fetch(core + path, { method: data ? "POST" : "GET",
    headers: { origin: app }, maxRedirects: 0, timeout: 15_000, data });
  try {
    expect(response.status()).toBe(200);
    return await response.json();
  } finally { await response.dispose(); }
}

export async function createWorkspaceProject(page: Page, stand: JourneyStand, name: string) {
  const { auth, app, core } = stand.origins;
  const email = `merchant-${randomUUID()}@example.test`, password = randomUUID();
  await page.goto(`${auth}/sign-up?${new URLSearchParams({ redirectTo: `${app}/` })}`);
  await page.locator('input[name="name"]').fill("Journey owner");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  const confirmation = page.locator('input[name="confirmPassword"]');
  if (await confirmation.count()) await confirmation.fill(password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL(url => url.origin === auth && url.pathname === "/check-email");
  const mail = await stand.readMail(email);
  const target = new URL(/href="([^"]+)"/.exec(mail.html)![1]!.replaceAll("&amp;", "&"));
  requireProof(mail.to === email && target.origin === auth && target.pathname === "/verify-email" &&
    target.searchParams.get("token") && !target.username && !target.password && !target.hash);
  await page.goto(target.href);
  await page.waitForURL(url => url.origin === app && /^\/[\w-]+\/projects$/.test(url.pathname));
  const workspaceId = new URL(page.url()).pathname.split("/")[1]!;
  const { user } = await (await page.request.get(`${core}/api/auth/get-session`, { maxRedirects: 0 })).json();
  expect(user).toMatchObject({ email, emailVerified: true });
  return { email, password, ...await projectWizard(page, stand.origins, workspaceId, name) };
}

type ConsoleOrigins = Pick<Origins, "app" | "core" | "assets">;

export async function projectWizard(page: Page, { app, core }: ConsoleOrigins, workspaceId: string, name: string) {
  const create = page.getByRole("button", { name: "Create Project", exact: true });
  const dialog = page.getByRole("dialog");
  await create.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(dialog.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await create.click();
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Add details" }).click();
  const next = dialog.getByRole("button", { name: "Next" });
  await expect(next).toBeDisabled();
  for (const goal of ["Customer referrals", "Affiliate referrals"]) await dialog.getByLabel(goal).check();
  await next.click();
  await dialog.getByLabel("SaaS").check();
  await next.click();
  await dialog.getByLabel("Stripe").check();
  await dialog.getByRole("button", { name: "Back" }).click();
  await expect(dialog.getByLabel("SaaS")).toBeChecked();
  await next.click();
  await expect(dialog.getByLabel("Stripe")).toBeChecked();
  const [created] = await Promise.all([
    page.waitForResponse(r => r.url() === `${core}/apps/v1/workspaces/${workspaceId}/projects` && r.request().method() === "POST"),
    dialog.getByRole("button", { name: "Create Project" }).click(),
  ]);
  expect(created.status()).toBe(200);
  const { id: projectId, sandbox, clientId, metadata } = await created.json();
  expect(JSON.parse(metadata).refref).toMatchObject({ appType: "saas", paymentProvider: "stripe", useCase: "referrals,affiliates" });
  requireProof(projectId && clientId && sandbox.id && sandbox.id !== projectId && sandbox.clientId !== clientId);
  await page.waitForURL(`${app}/${workspaceId}/${projectId}/programs`);
  await page.reload();
  for (const [label, id] of [["Sandbox", sandbox.id], ["Live", projectId]] as const) {
    const link = page.getByRole("link", { name: label, exact: true });
    await link.click();
    await page.waitForURL(`${app}/${workspaceId}/${id}/programs`);
    await expect(link).toHaveAttribute("aria-current", "page");
  }
  return { workspaceId, projectId, sandboxId: sandbox.id, clientId };
}

export async function installProgram(page: Page, origins: ConsoleOrigins, workspace: string, project: string, kind: "referral" | "loyalty") {
  const { app, core } = origins;
  const programs = `/${workspace}/${project}/programs`;
  const name = `Journey ${kind}`;
  await page.goto(app + programs);
  await page.getByRole("button", { name: "New program", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`Start from scratch.*empty ${kind} Program`, "i") }).click();
  await page.getByLabel("Program name").fill(name);
  if (kind === "referral") await page.locator("#program-landing").fill(`${app}/`);
  const next = page.getByRole("button", { name: "Continue", exact: true });
  await next.click();
  await page.getByLabel("Reward name").fill(`${name} benefit`);
  await next.click();
  if (kind === "referral") {
    await page.waitForURL(url => url.searchParams.get("step") === "widget");
    await next.click();
  }
  const [created] = await Promise.all([
    page.waitForResponse(r => r.url() === `${core}/apps/v1/workspaces/${workspace}/projects/${project}/programs` &&
      r.request().method() === "POST"),
    page.getByRole("button", { name: "Go live", exact: true }).click(),
  ]);
  expect(created.status()).toBe(200);
  const program = await created.json();
  expect(program).toMatchObject({ kind, name, projectId: project });
  await page.waitForURL(url => url.origin === app && url.pathname === `${programs}/${program.id}` && url.searchParams.get("tab") === "tracking");
  await page.reload();
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  for (const id of [project, program.id]) await expect(page.getByText(id, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Check again" }).click();
  if (kind === "referral") {
    await page.getByRole("navigation", { name: "Program sections" }).getByRole("link", { name: "Widget" }).click();
    await expect(page.getByRole("heading", { name: "Install the Widget" })).toBeVisible();
    await expect(page.locator("pre").filter({ hasText: "showReferralWidget" })).toContainText(origins.assets);
  }
  return program.id as string;
}

// Keep fixture creation below the real gateway's ten requests/s per IP. Never
// retry a mutation after an unknown result or bypass Auth's own limits.
async function populate100(create: (n: number) => Promise<unknown>) {
  for (let i = 0; i < 100; i++) {
    const start = performance.now();
    await create(i);
    const remaining = 125 - (performance.now() - start);
    if (remaining > 0) await pace(remaining);
  }
}

export async function workspaceTail(stand: { origins: Pick<Origins, "app" | "core" | "api"> }, page: Page, second: Page, email: string) {
  const { app, api, core } = stand.origins;
  const call = (path: string, data?: object) => coreRequest(page, stand, path, data);
  const org = "/api/auth/organization/";
  await populate100(async i => {
    // Better Auth counts consecutive requests to this route across accounts
    // on one IP. Its 100-request window resets only after 10 s of inactivity.
    if (i === 50) await pace(10_100);
    return call(org + "create", { name: `Workspace ${i}`, slug: `ws-${randomUUID()}` });
  });
  const list = "/api/auth/refref/workspaces?limit=100";
  const first = await call(list);
  expect(first.items).toHaveLength(100);
  expect(first.nextCursor).toBeTruthy();
  const tail = await call(`${list}&after=${encodeURIComponent(first.nextCursor)}`);
  const workspace = tail.items[0].id;
  expect(first.items.some((item: { id: string }) => item.id === workspace)).toBe(false);
  const root = `/apps/v1/workspaces/${workspace}`;
  const project = await call(root + "/projects", { name: "Tail project" });
  const deepLink = `${app}/${workspace}/settings/api-keys`;
  await page.goto(deepLink);
  await page.getByRole("button", { name: "Create key" }).click();
  const dialog = page.getByRole("dialog");
  const name = `Two years ${randomUUID()}`;
  await dialog.locator("#name").fill(name);
  await dialog.getByRole("radio", { name: "Only these projects" }).click();
  await dialog.getByRole("checkbox", { name: "Tail project" }).click();
  await dialog.locator("#expiry").click();
  await page.getByRole("option", { name: "2 years" }).click();
  const issue = "/api/auth/refref/api-keys";
  const [issued] = await Promise.all([
    page.waitForResponse(r => r.url() === core + issue && r.request().method() === "POST"),
    dialog.getByRole("button", { name: "Create key" }).click(),
  ]);
  expect(issued.status()).toBe(200);
  const credential = await issued.json();
  expect(Math.round((Date.parse(credential.expiresAt) - Date.parse(credential.createdAt)) / 1000)).toBe(63_072_000);
  await expect(dialog.getByLabel("API key", { exact: true })).toHaveValue(credential.key);
  await dialog.getByRole("button", { name: "Done" }).click();
  const readPrograms = async (id: string) => {
    const response = await page.request.get(`${api}/v1/programs?projectId=${id}`, {
      headers: { "x-api-key": credential.key }, maxRedirects: 0,
    });
    return response.status();
  };
  expect(await readPrograms(project.id)).toBe(200);
  expect(await readPrograms(project.sandbox.id)).toBe(404);
  await populate100(i => call(issue, { name: `Read ${i}`, organizationId: workspace,
    configId: "live", preset: "read_only", projectIds: [project.id], expiresIn: 2_592_000 }));
  await page.reload();
  const revoke = page.getByRole("button", { name: `Revoke ${name}`, exact: true });
  const more = page.getByRole("button", { name: "Load more API keys" });
  await expect(page.locator("tr[data-row-id]")).toHaveCount(50);
  await more.click();
  await expect(page.locator("tr[data-row-id]")).toHaveCount(100);
  await expect(revoke).toHaveCount(0);
  await more.click();
  await revoke.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Revoke key" }).click();
  await expect(page.getByRole("alertdialog")).toBeHidden();
  await expect(revoke).toHaveCount(0);
  expect(await readPrograms(project.id)).toBe(401);

  const invitation = await call(org + "invite-member", { organizationId: workspace, email, role: "member" });
  await coreRequest(second, stand, org + "accept-invitation", { invitationId: invitation.id });
  const team = await call(root + "/team");
  const member = team.members.find((m: { email: string }) => m.email === email);
  await call(root + "/team/role", { memberId: member.memberId, role: "owner" });
  await call(root + "/leave", {});
  await page.goto(deepLink);
  await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create key" })).toHaveCount(0);
  const denied = await page.request.get(`${core}${issue}?organizationId=${workspace}`, { maxRedirects: 0 });
  expect(denied.status()).toBe(403);
}
