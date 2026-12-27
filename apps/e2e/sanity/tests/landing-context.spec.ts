import { createRequire } from "node:module";
import { expect, test } from "@playwright/test";

const { journey } = createRequire(import.meta.url)("../../../../scripts/autonomy.mjs");
type Stand = { origins: { partner: string; "classic-refer": string; site: string } };
type Historical = { history: { code: string; programId: string } };

for (const profile of ["from-B", "from-F"] as const) {
  test(`${profile}: noIdentityInLocation`, async ({ browser }) => {
    test.setTimeout(1_000_000);
    await journey(profile, "landingPrivacy", async ({ origins }: Stand, { history }: Historical) => {
      const page = await browser.newPage();
      try {
        const { programId, code } = history;
        // Both independently restored fixtures have the local merchant as the
        // approved destination. Only the public referral code may be added.
        for (const prefix of [origins["classic-refer"], `${origins.partner}/r`]) {
          const alias = `${prefix}/${code}?email=unwanted%40example.test&participantId=no`;
          const response = await page.request.get(alias, { maxRedirects: 0 });
          expect([302, 307]).toContain(response.status());
          expect(response.headers()["set-cookie"]).toBeUndefined();
          const target = new URL(response.headers().location!);
          expect(target.origin).toBe(origins.site);
          expect([...target.searchParams]).toEqual([["refcode", code]]);
          const result = await page.goto(alias);
          expect(result?.status()).toBe(200);
          expect(page.url()).toBe(target.href);
          expect(await result!.request().headerValue("referer")).toBeNull();
          expect(await page.evaluate(() => document.referrer)).toBe("");
          expect(await page.context().cookies()).toEqual([]);
        }
        const context = `${origins.partner}/tracking/v1/landing-context`;
        const preflight = await page.request.fetch(context, { method: "OPTIONS", maxRedirects: 0, headers: {
          Origin: origins.site, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-api-key,content-type",
        } });
        expect(preflight.status()).toBe(403);
        expect(preflight.headers()["access-control-allow-origin"]).toBeUndefined();
        const unavailable = await page.evaluate(async ({ context, programId, code }) => {
          try {
            await fetch(context, { method: "POST", credentials: "include", body: JSON.stringify({ programId, code }) });
            return false;
          } catch (error) { return error instanceof TypeError; }
        }, { context, programId, code });
        expect(unavailable).toBe(true);
        expect(await page.context().cookies()).toEqual([]);
      } finally { await page.close(); }
    });
  });
}
