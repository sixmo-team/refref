import { randomUUID } from "node:crypto";
import { setTimeout as pace } from "node:timers/promises";
import { expect, test, type Page } from "@playwright/test";
import { signup } from "../fixtures/account";
import { coreRequest, createWorkspaceProject, withJourney, type JourneyStand } from "../fixtures/journey";

test.setTimeout(1_200_000);

async function install(page: Page, stand: JourneyStand, workspace: string, project: string, kind: "referral" | "loyalty") {
  const { app, core } = stand.origins;
  const programs = `/${workspace}/${project}/programs`;
  const name = `Journey ${kind}`;
  await page.goto(app + programs);
  await page.getByRole("link", { name: "New program", exact: true }).click();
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
    await expect(page.locator("pre").filter({ hasText: "showReferralWidget" })).toContainText(stand.origins.assets);
  }
  return program.id as string;
}

test("coreJourney: verified owner, project wizard, both live programs and their installation", async ({ browser }) => {
  await withJourney("private", "core", async stand => {
    const page = await browser.newPage({ locale: "en-US", colorScheme: "light", viewport: { width: 375, height: 812 } });
    try {
      const merchant = await createWorkspaceProject(page, stand, "Journey store");
      const { workspaceId, projectId, sandboxId } = merchant;
      await expect(page.locator("html")).toHaveClass(/\blight\b/);
      await expect(page.getByRole("group", { name: "Environment" })).toBeInViewport();
      await page.emulateMedia({ colorScheme: "dark" });
      await page.reload();
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      await page.setViewportSize({ width: 1280, height: 900 });
      const ids = [];
      for (const kind of ["referral", "loyalty"] as const)
        ids.push(await install(page, stand, workspaceId, projectId, kind));
      expect(ids[0]).not.toBe(ids[1]);
      const base = `/apps/v1/workspaces/${workspaceId}/projects`;
      expect(await coreRequest(page, stand, `${base}/${sandboxId}/programs`)).toEqual([]);
      const programs = await coreRequest(page, stand, `${base}/${projectId}/programs`);
      expect(programs.map((program: { id: string }) => program.id).sort()).toEqual(ids.sort());
      const selected = await coreRequest(page, stand, `${base}/${projectId}`);
      expect(JSON.parse(selected.metadata).refref).toMatchObject({ appType: "saas", paymentProvider: "stripe",
        useCase: "referrals,affiliates" });
      expect((await stand.journey("inspect", { view: "guard" })).demoRows).toBe(0);
    } finally { await page.close(); }
  });
});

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

test("workspaceTail: recheck deep membership and revoke a two-year key beyond the first hundred", async ({ browser }) => {
  await withJourney("private", "core", async stand => {
    const { app, api, core, auth } = stand.origins;
    const page = await browser.newPage({ locale: "en-US" });
    const second = await browser.newPage({ locale: "en-US" });
    try {
      await signup(stand, page, `${auth}/callback`);
      const other = await signup(stand, second, `${auth}/callback`);
      const call = (path: string, data?: object) => coreRequest(page, stand, path, data);
      const org = "/api/auth/organization/";
      await populate100(i => call(org + "create", { name: `Workspace ${i}`, slug: `ws-${randomUUID()}` }));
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

      const invitation = await call(org + "invite-member", { organizationId: workspace, email: other.email, role: "member" });
      await coreRequest(second, stand, org + "accept-invitation", { invitationId: invitation.id });
      const team = await call(root + "/team");
      const member = team.members.find((m: { email: string }) => m.email === other.email);
      await call(root + "/team/role", { memberId: member.memberId, role: "owner" });
      await call(root + "/leave", {});
      await page.goto(deepLink);
      await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Create key" })).toHaveCount(0);
      const denied = await page.request.get(`${core}${issue}?organizationId=${workspace}`, { maxRedirects: 0 });
      expect(denied.status()).toBe(403);
    } finally { await Promise.all([page.close(), second.close()]); }
  });
});
