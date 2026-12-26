import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import { createServer } from "node:https";
import { once } from "node:events";
import { readFileSync, realpathSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

const { journey } = createRequire(import.meta.url)("../../../../scripts/autonomy.mjs");
type Stand = { origins: Record<"partner" | "classic-api" | "classic-assets" | "classic-refer", string>; caFile: string };
type Fixture = { projectId: string; participantId: string; token: string; title: string; triggerText: string };

// Only the disposable merchant's own TLS pair and a short-lived participant
// JWT from the restored fixture. Never mount a project secret in Chromium.
function merchant(stand: Stand, projectId: string) {
  const file = (name: string) => {
    const path = join(dirname(stand.caFile), name);
    const info = lstatSync(path);
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o027 || info.size > 65536 || realpathSync(path) !== path)
      throw new Error("Untrusted merchant fixture");
    return readFileSync(path);
  };
  const client: Fixture = JSON.parse(file("merchant.json").toString("utf8"));
  if (client.projectId !== projectId || !client.participantId || !client.token || !client.title || !client.triggerText)
    throw new Error("Missing restored merchant");
  const { origins } = stand;
  const nonce = randomUUID();
  const server = createServer({ cert: file("merchant.crt"), key: file("merchant.key") }, (req, res) => {
    const url = new URL(req.url!, "https://merchant.refref.test");
    if (req.method !== "GET" || req.headers.host !== "merchant.refref.test:4431" ||
      !["/direct", "/partner"].includes(url.pathname) || url.searchParams.get("ticket") !== nonce)
      return void res.writeHead(404).end();
    const direct = url.pathname === "/direct";
    const src = direct ? origins["classic-assets"] : `${origins.partner}/assets`;
    const init = { productId: projectId, participantId: client.participantId, token: client.token,
      ...(direct ? {} : { apiUrl: `${origins.partner}/tracking` }) };
    const commands = JSON.stringify([["init", init], ["open"]]).replaceAll("<", "\\u003c");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
    res.end(`<!doctype html><html><head><title>Fixture merchant</title>
      <script src="${src}/attribution.v1.js"></script>
      <script>window.RefRef = ${commands}</script><script src="${src}/widget.v1.js"></script>
      </head><body><form><input name="email"></form></body></html>`);
  });
  return { server, nonce, title: client.title, triggerText: client.triggerText };
}

for (const profile of ["from-B", "from-F"] as const) {
  test(`${profile}: threeOrigins`, async ({ browser }) => {
    test.setTimeout(1_000_000);
    await journey(profile, "classicEmbed", async (stand: Stand, before: { history: { projectId: string; code: string } }) => {
      const { projectId, code } = before.history;
      const { server, nonce, title, triggerText } = merchant(stand, projectId);
      server.listen({ host: "127.0.0.1", port: 4431, exclusive: true });
      await once(server, "listening");
      let issued: string | undefined;
      try {
        for (const direct of [true, false]) {
          const page = await browser.newPage();
          try {
            const base = direct ? stand.origins["classic-api"] : `${stand.origins.partner}/tracking`;
            const response = page.waitForResponse(r => r.url() === `${base}/v1/widget/init` && r.request().method() === "POST");
            await page.goto(`https://merchant.refref.test:4431/${direct ? "direct" : "partner"}?refcode=${code}&ticket=${nonce}`);
            const init = await response;
            expect(init.status()).toBe(200);
            expect(init.request().postDataJSON()).toEqual({ productId: projectId, refcode: code });
            expect(await init.request().headerValue("cookie")).toBeNull();
            const link = (await init.json()).referralLink as string;
            const prefix = direct ? stand.origins["classic-refer"] : `${stand.origins.partner}/r`;
            expect(link.startsWith(`${prefix}/`)).toBe(true);
            const ownCode = link.slice(prefix.length + 1);
            expect(ownCode).toMatch(/^[a-z0-9]{7}$/);
            expect(ownCode).not.toBe(code);
            if (issued) expect(ownCode).toBe(issued);
            issued = ownCode;
            const dialog = page.getByRole("dialog");
            await expect(dialog.getByRole("heading", { name: title, exact: true })).toBeVisible();
            await expect(dialog.locator("input")).toHaveValue(link);
            await dialog.getByRole("button", { name: "Close" }).click();
            await expect(dialog).toBeHidden();
            const launcher = page.getByTestId("refref-widget-trigger");
            await expect(launcher).toHaveText(triggerText);
            await launcher.click();
            await expect(dialog).toBeVisible();
          } finally { await page.close(); }
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
      }
    });
  });
}
