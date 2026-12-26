import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

import { expect, test } from "@playwright/test";
import { request } from "../fixtures/account.js";

const { withIsolation } = createRequire(import.meta.url)("../../../../scripts/isolation.mjs");
type Stand = {
  caFile: string;
  origins: { auth: string; app: string; core: string; partner: string };
  autonomy(action: "inspect", data: object): Promise<{ autonomy: string; history: {
    workspaceId: string; projectId: string; programId: string;
  } }>;
};

const { ownerOf } = createRequire(import.meta.url)("../../../../scripts/autonomy.mjs");

for (const profile of ["from-B", "from-F"] as const) {
  test(`${profile}: designRoundTrip on the restored owner's Single`, async ({ browser }) => {
    test.setTimeout(800_000);
    await withIsolation({ profile: "signup", project: `design-${randomUUID()}`, mail: "smtp", webhook: false,
      classic: true, autonomy: profile }, async (stand: Stand) => {
      const { auth, app, core, partner } = stand.origins;
      const before = await stand.autonomy("inspect", {});
      expect(before.autonomy).toBe(profile);
      const { workspaceId, projectId, programId } = before.history;
      const page = await browser.newPage({ locale: "en-US" });
      try {
        const signin = await page.request.post(`${core}/api/auth/sign-in/email`, {
          maxRedirects: 0, headers: { origin: auth }, data: ownerOf(stand, workspaceId),
        });
        expect(signin.status()).toBe(200);
        const api = `${core}/apps/v1/workspaces/${workspaceId}`;
        await page.goto(`${app}/${workspaceId}/${projectId}/partners/${programId}`);
        expect((await request(page, `${api}/team`)).currentUserRole).toBe("owner");
        const endpoint = `${api}/projects/${projectId}/partner/programs/${programId}`;
        const program = await request(page, endpoint);
        expect(program.templateId).toBe("single-sided");
        expect(program.widgetConfig.referralLink).toBe("");
        const changed = program.widgetConfig.title === "Приглашение" ? "Пригласить друзей" : "Приглашение";
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        await button("Design").click();
        await page.locator("#classic-title").fill(changed);
        const response = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "PATCH");
        await button("Save design").click();
        const saved = await response;
        expect(saved.status()).toBe(200);
        expect(saved.request().postDataJSON()).toEqual({ revision: program.revision, widgetConfig: { title: changed } });
        await expect(page.getByText("Design saved.", { exact: true })).toBeVisible();
        const latest = await request(page, endpoint);
        expect(latest.widgetConfig).toEqual({ ...program.widgetConfig, title: changed });
        expect(latest.rules).toEqual(program.rules);
        await page.reload();
        await button("Design").click();
        await expect(page.locator("#classic-title")).toHaveValue(changed);
        await button("Open preview").click();
        const preview = page.locator("[data-refref-portal]").getByRole("dialog");
        await expect(preview.getByRole("heading", { name: changed })).toBeVisible();
        await expect(preview.getByLabel("Your referral link", { exact: true })).toHaveValue("");
        await preview.getByRole("button", { name: "Close", exact: true }).click();
        await button("Installation").click();
        const browserCode = page.locator("pre").filter({ hasText: "window.RefRef.init" });
        await expect(browserCode).toContainText(`${partner}/tracking`);
        await expect(browserCode).not.toContainText(/secret|apiKey|programId/i);
        await expect(page.locator(`a[href="/${workspaceId}/${projectId}/settings/secrets"]`)).toBeVisible();
      } finally { await page.close(); }
    });
  });
}
