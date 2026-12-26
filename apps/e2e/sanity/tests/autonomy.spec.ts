import { createRequire } from "node:module";
import { expect, test, type Page } from "@playwright/test";
import { request, signup } from "../fixtures/account.js";

interface Stand {
  origins: { site: string; auth: string; core: string; app: string; api: string; assets: string; partner: string; "classic-api": string; "classic-assets": string };
  readMail(to: string): Promise<{ to: string; html: string }>;
}
const { profiles, coldNavigation, journey, sourceBytes } = createRequire(import.meta.url)("../../../../scripts/autonomy.mjs");
type SourcePin = { commit: string; sha256: string };

async function checkArchive(page: Page, app: string, pin: SourcePin) {
  await expect(page).toHaveURL(`${app}/source/`);
  expect(pin.commit).toMatch(/^[a-f0-9]{40}$/);
  const path = `/source/refref-${pin.commit}.tar`;
  const anchor = page.getByRole("link", { name: "Download Corresponding Source" });
  await expect(anchor).toHaveAttribute("href", path);
  const [download] = await Promise.all([page.waitForEvent("download"), anchor.click()]);
  try {
    expect(download.url()).toBe(app + path);
    await sourceBytes(pin, await download.createReadStream());
  } finally { await download.delete(); }
}

// PerformanceNavigationTiming alone cannot distinguish every prefetch hit.
async function cold(page: Page, url: string) {
  const session = await page.context().newCDPSession(page);
  const cached = new Set<string>();
  let documentId: string | undefined;
  let response: { status: number; fromServiceWorker?: boolean; fromDiskCache?: boolean; fromPrefetchCache?: boolean } | undefined;
  session.on("Network.requestServedFromCache", event => cached.add(event.requestId));
  session.on("Network.responseReceived", event => {
    if (event.type === "Document" && event.response.url === url) {
      documentId = event.requestId;
      response = event.response;
    }
  });
  await session.send("Network.enable");
  await session.send("Network.setCacheDisabled", { cacheDisabled: true });
  await page.goto(url);
  if (!documentId || !response) throw new Error("Document origin changed");
  const timing = await page.evaluate(() => {
    const [n] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    if (!n) throw new Error("Missing document timing");
    return { workerStart: n.workerStart, transferSize: n.transferSize, encodedBodySize: n.encodedBodySize };
  });
  coldNavigation({ ...timing, status: response.status, servedFromCache: cached.has(documentId),
    fromServiceWorker: response.fromServiceWorker ?? false, fromDiskCache: response.fromDiskCache ?? false,
    fromPrefetchCache: response.fromPrefetchCache ?? false });
  await session.detach();
}

for (const profile of profiles) {
  test(`${profile}: offlineWalk`, async ({ browser }) => {
    test.setTimeout(1_000_000);
    await journey(profile, "offlineWalk", async ({ origins }: Stand, _state: unknown, _fixture: unknown, pin: SourcePin) => {
      const page = await browser.newPage();
      const errors: string[] = [];
      const site = origins.site;
      const allowed = new Set([site, ...Object.values(origins)]);
      page.on("request", req => { if (!allowed.has(new URL(req.url()).origin)) errors.push("foreign"); });
      page.on("response", res => {
        if (["script", "stylesheet", "image", "font"].includes(res.request().resourceType()) && !res.ok()) errors.push("asset");
      });
      try {
        await cold(page, `${site}/docs/platform`);
        await page.getByRole("searchbox").fill("Restore a backup");
        await page.locator("#results").getByText("Restore a backup", { exact: true }).first().click();
        await expect(page.getByRole("heading", { name: "Restore a backup", exact: true })).toBeVisible();
        const offer = page.getByRole("link", { name: /corresponding source/i }).first();
        await expect(offer).toBeVisible();
        await expect(offer).toHaveAttribute("href", `${origins.app}/source/`);
        await offer.click();
        await checkArchive(page, origins.app, pin);
        for (const [prefix, paths] of [[origins.assets, ["/widget.js", "/attribution.js"]],
          [origins.partner, ["/assets/widget.v1.js", "/assets/attribution.v1.js"]],
          [origins["classic-assets"], ["/widget.v1.js", "/attribution.v1.js"]]] as const) {
          for (const path of paths) {
            const script = await page.request.get(prefix + path, { maxRedirects: 0 });
            expect(script.status()).toBe(200);
            expect(script.headers()["content-type"]).toMatch(/javascript/);
          }
        }
        await cold(page, `${origins.auth}/check-email`);
        await expect(offer).toHaveAttribute("href", `${origins.app}/source/`);
        await offer.click();
        await checkArchive(page, origins.app, pin);
        expect(errors).toEqual([]);
      } finally { await page.close(); }
    });
  });

  test(`${profile}: smtpRoundTrip`, async ({ browser }) => {
    test.setTimeout(1_000_000);
    await journey(profile, "smtpRoundTrip", async (stand: Stand, _state: unknown, _fixture: unknown, pin: SourcePin) => {
      const { auth, app, core } = stand.origins;
      const account = await browser.newPage();
      const partner = await browser.newPage();
      const api = `${core}/api/auth/`;
      try {
        const form = await signup(stand, account, `${auth}/callback`);
        await signup(stand, partner, `${app}/participant-portal/join/prg_0123456789`);
        expect(await request(partner, api + "organization/list")).toEqual([]);
        const [workspace] = await request(account, api + "organization/list");
        await account.goto(app);
        await account.waitForURL(`${app}/${workspace.id}/projects`);
        await expect(account.getByRole("button", { name: "Create Project" })).toBeVisible();
        await expect(account.getByRole("link", { name: /corresponding source/i }).first()).toHaveAttribute("href", "/source/");
        const denied = await partner.request.get(`${core}/apps/v1/workspaces/${workspace.id}/projects`, { maxRedirects: 0 });
        expect(denied.status()).toBe(404);
        await request(account, api + "sign-out", {});
        expect(await request(account, api + "get-session")).toBeNull();
        await account.goto(`${auth}/check-email`);
        await request(account, api + "sign-in/email", { email: form.email, password: form.password });
        expect((await request(account, api + "organization/list")).map((item: { id: string }) => item.id)).toEqual([workspace.id]);
        await account.goto(`${app}/${workspace.id}/projects`);
        await account.getByRole("link", { name: /corresponding source/i }).first().click();
        await checkArchive(account, app, pin);
      } finally { await account.close(); await partner.close(); }
    });
  });
}
