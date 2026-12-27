import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signup } from "../fixtures/account";
import { coreRequest, createWorkspaceProject, installProgram, withJourney, workspaceTail } from "../fixtures/journey";

test.setTimeout(1_200_000);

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
        ids.push(await installProgram(page, stand.origins, workspaceId, projectId, kind));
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

test("workspaceTail: recheck deep membership and revoke a two-year key beyond the first hundred", async ({ browser }) => {
  await withJourney("private", "core", async stand => {
    const { auth } = stand.origins;
    const page = await browser.newPage({ locale: "en-US" });
    const second = await browser.newPage({ locale: "en-US" });
    try {
      await signup(stand, page, `${auth}/callback`);
      const other = await signup(stand, second, `${auth}/callback`);
      await workspaceTail(stand, page, second, other.email);
    } finally { await Promise.all([page.close(), second.close()]); }
  });
});
