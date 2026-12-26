import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { expect, test } from "@playwright/test";
import { request, signup } from "../fixtures/account.js";

interface Stand {
  origins: { app: string; auth: string; core: string; api: string };
  readMail(to: string): Promise<{ to: string; html: string }>;
  trace(): Promise<{ attempts: { source: string; destinationClass: string; verdict: string }[] }>;
}
const { withIsolation } = createRequire(import.meta.url)("../../../../scripts/isolation.mjs");



for (const diagnostics of ["off", "on", "unavailable"] as const) {
  test(`localNotPosthog: private Console and portal (${diagnostics})`, async ({ browser }) => {
    test.setTimeout(800_000);
    await withIsolation({ project: `usage-${randomUUID()}`, mail: "smtp", webhook: false, profile: "signup", diagnostics },
      async (stand: Stand) => {
        const { app, auth, core } = stand.origins;
        const api = `${core}/api/auth/`;
        const endpoint = `${core}/apps/v1/local-diagnostics`;
        const canary = `private-${randomUUID()}@example.test`;
        const reports: string[] = [];
        const violations: string[] = [];
        const merchant = await browser.newPage();
        const portal = await browser.newPage();
        for (const page of [merchant, portal]) {
          page.on("request", r => {
            const url = new URL(r.url());
            if (!Object.values(stand.origins).includes(url.origin) || r.url().includes(canary) ||
                r.postData()?.includes(canary)) violations.push("unexpected request");
            if (r.url().startsWith(endpoint)) reports.push(r.url().slice(endpoint.length));
          });
        }

        try {
          const form = await signup(stand, merchant, `${auth}/callback`);
          await signup(stand, portal, `${app}/participant-portal/join/prg_0123456789`);
          const repeated = await merchant.request.post(api + "sign-up/email", { headers: { origin: auth }, data: form });
          expect([200, 422]).toContain(repeated.status());
          expect(await request(portal, api + "organization/list")).toEqual([]);
          const list = await request(merchant, api + "organization/list");
          expect(list).toHaveLength(1);
          const workspace = list[0].id;
          await merchant.goto(app);
          await merchant.waitForURL(`${app}/${workspace}/projects`);
          await expect(merchant.getByRole("button", { name: "Create Project" })).toBeVisible();
          const team = await request(merchant, `${core}/apps/v1/workspaces/${workspace}/team`);
          expect(team.currentUserRole).toBe("owner");
          expect(team.counts).toMatchObject({ owners: 1, total: 1 });
          const { id } = await request(merchant, api + "organization/create", { name: "Second", slug: "second-workspace" });
          expect(id).not.toBe(workspace);
          await merchant.goto(`${app}/${id}`);
          await merchant.waitForURL(`${app}/${id}/projects`);
          expect((await request(merchant, api + "get-session")).session.activeOrganizationId).toBe(id);
          expect(reports).toEqual([]);
          const response = diagnostics === "off" ? null : merchant.waitForResponse(r => r.url() === endpoint);
          await merchant.evaluate(message => {
            window.dispatchEvent(new ErrorEvent("error", { message, error: new Error(message) }));
          }, canary);
          if (response) {
            const delivery = await response;
            expect(delivery.status()).toBe(204);
            expect(delivery.request().postDataJSON()).toEqual({ code: "exception" });
            expect(delivery.request().headers().origin).toBe(core);
            expect(reports).toEqual(["/frame", ""]);
          }
          await expect(merchant.locator(`iframe[src="${endpoint}/frame"]`)).toHaveCount(0);
          for (const page of [merchant, portal]) {
            await request(page, api + "sign-out", {});
            expect(await request(page, api + "get-session")).toBeNull();
          }
          await merchant.goto(`${auth}/check-email`);
          await request(merchant, api + "sign-in/email", { email: form.email, password: form.password });
          await merchant.goto(app);
          await merchant.waitForURL(`${app}/${id}/projects`);
          await expect(merchant.getByRole("button", { name: "Create Project" })).toBeVisible();
          // Run checkout through the real Sandbox intake, not a payment provider.
          // Keep the one-shot test key in the runner, never in the browser or a trace.
          const project = await merchant.request.post(`${core}/apps/v1/workspaces/${id}/projects`, {
            headers: { origin: app }, data: { name: "Synthetic checkout" }, maxRedirects: 0,
          });
          expect(project.status()).toBe(200);
          const projectId = (await project.json()).sandbox.id;
          const issued = await merchant.request.post(api + "refref/api-keys", {
            headers: { origin: app }, maxRedirects: 0, data: {
              organizationId: id, projectIds: [projectId], name: "Checkout", configId: "sandbox",
              preset: "custom", permissions: { intake: ["write"], referrals: ["read"] },
            },
          });
          expect(issued.status()).toBe(200);
          const headers = { "x-api-key": (await issued.json()).key };
          const externalResourceId = randomUUID();
          const purchase = await merchant.request.post(`${stand.origins.api}/v1/track/events`, {
            headers, maxRedirects: 0, data: { projectId, type: "purchase",
              participant: { kind: "individual", externalId: randomUUID() },
              purchase: { resourceType: "order", externalResourceId, paidAt: new Date().toISOString(),
                currency: "USD", currencyExponent: 2, paidAmountMinor: "350", taxMinor: "0", commissionableAmountMinor: "350" },
            },
          });
          expect(purchase.status()).toBe(200);
          const { eventId } = await purchase.json();
          expect(eventId).toBeTruthy();
          const history = await merchant.request.get(`${stand.origins.api}/v1/purchases?projectId=${projectId}`, {
            headers, maxRedirects: 0,
          });
          expect(history.status()).toBe(200);
          expect((await history.json()).data).toMatchObject([{ eventId, externalResourceId, paidAmountMinor: "350" }]);
          for (const origin of [app, core, auth]) {
            for (const path of ["/ingest", "/ingest/static/analytics.js"])
              expect((await merchant.request.get(origin + path, { maxRedirects: 0 })).status()).toBe(404);
          }
          if (diagnostics === "off") expect(reports).toEqual([]);
          expect(violations).toEqual([]);
          const { attempts } = await stand.trace();
          expect(attempts.some(r => r.source === "browser" && r.destinationClass === "local")).toBe(true);
          expect(attempts.some(r => r.destinationClass === "smtp")).toBe(true);
          expect(attempts.every(r => r.verdict === "allowed" && ["local", "smtp"].includes(r.destinationClass))).toBe(true);
        } finally {
          await merchant.close();
          await portal.close();
        }
      });
  });
}
