// Dev-only: run against the admitted release bytes in a disposable browser.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

const { chromium } = createRequire(new URL("../../../../apps/api/package.json", import.meta.url))("playwright");
const scripts = new Map();
let browser;
before(async () => {
  for (const [url, file] of [
    ["/widget.js", "../../dist/classic/widget.umd.js"],
    ["/widget.es.js", "../../dist/classic/widget.es.js"],
    ["/native.js", "../../dist/widget.umd.js"],
    ["/attribution.js", "../../../attribution-script/dist/classic/attribution-script.umd.js"],
  ]) scripts.set(url, await readFile(new URL(file, import.meta.url)));
  browser = await chromium.launch({ executablePath: process.env.REFREF_BROWSER });
});
after(() => browser?.close());

const design = {
  position: "top-right", icon: "heart", triggerText: "Invite", title: "Share tea", subtitle: "Friends",
  productName: "Чай", shareMessage: "Вместе & {productName}", logoUrl: "",
  enabledPlatforms: { telegram: true, facebook: true, instagram: true, linkedin: true, twitter: true, email: false, whatsapp: true },
  referralLink: "https://partner.example/r/fresh",
};
const params = { productId: "store", participantId: "local", token: "fixture" };
const init = (page, options = params) => page.evaluate((input) => window.RefRef.init(input), options);

async function receiver(t, markup = "") {
  const posts = [];
  const release = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    if (scripts.has(req.url)) {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(scripts.get(req.url));
    }
    if (req.method === "GET") {
      if (req.url === "/denied") res.setHeader("Permissions-Policy", "clipboard-write=()");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><body>${markup}`);
    }
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-allow-methods", "POST");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const auth = req.headers.authorization;
    posts.push({ path: req.url, auth, body: JSON.parse(body) });
    if (!auth) return res.writeHead(401).end();
    if (auth === "Bearer late") await release.promise;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(auth === "Bearer incomplete" ? { title: "Incomplete" } : design));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    release.resolve();
    server.close();
    server.closeAllConnections();
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, posts, release: release.resolve };
}

async function install(t, markup = '<script src="/widget.js"></script>') {
  const shop = await receiver(t, markup);
  const page = await browser.newPage({ serviceWorkers: "block" });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await page.goto(`${shop.origin}/?refcode=fresh`);
  return { page, shop };
}

test("classic owner controls init through denial, grant, revocation and expiry", async (t) => {
  const { page, shop } = await install(t, `<script src="/widget.js"></script>
    <script src="/attribution.js" data-refref-consent="false" data-cookie-options='{"Max-Age":1}'></script>`);
  await init(page);
  await page.evaluate((input) => {
    window.RefRefAttribution.setConsent(true);
    history.replaceState(null, "", "?refcode=changed");
    return window.RefRef.init(input);
  }, params);
  await page.evaluate(() => window.RefRefAttribution.setConsent(false));
  await init(page);
  await page.evaluate(() => window.RefRefAttribution.setConsent(true));
  assert.equal(await page.evaluate(() => window.RefRefAttribution.getCode()), "changed");
  await page.waitForFunction(() => window.RefRefAttribution.getCode() === undefined);
  await init(page);
  assert.deepEqual(shop.posts.map(({ body }) => body), [
    { productId: "store" }, { productId: "store", refcode: "fresh" }, { productId: "store" }, { productId: "store" },
  ]);
});

for (const loading of ["", "defer"]) {
  test(`queued classic init respects a later ${loading || "blocking"} consent owner`, async (t) => {
    const { page, shop } = await install(t, `<script>
      // The parser-blocking bundle must work on iOS 16.4 and Android WebView 111.
      delete Promise.withResolvers; delete URL.canParse;
      window.RefRef = [["init", ${JSON.stringify(params)}]]</script>
      <script ${loading} src="/widget.js"></script>
      <script ${loading} src="/attribution.js" data-refref-consent="false"></script>`);
    await page.getByTestId("refref-widget-trigger").waitFor();
    assert.deepEqual(shop.posts.map(({ body }) => body), [{ productId: "store" }]);
    assert.equal(await page.evaluate(() => document.cookie), "");
  });
}

test("native reinitialization moves the widget to the current inline target and back to floating", async (t) => {
  const { page, shop } = await install(t,
    '<div id="first"></div><div id="second"></div><script src="/native.js"></script>');
  const demo = { token: "demo", demo: true };
  for (const mount of ["#first", "#second"]) {
    await init(page, { ...demo, mount });
    await page.locator(mount).getByLabel("Your referral link").waitFor();
    assert.equal(await page.getByLabel("Your referral link").count(), 1);
  }
  await init(page, demo);
  await page.getByTestId("refref-widget-trigger").waitFor();
  assert.equal(await page.locator("#first > div, #second > div").count(), 0);
  assert.deepEqual(shop.posts, []);
});

test("classic ESM refuses an unknown recipient and distinguishes explicit F and B destinations", async (t) => {
  const api = await receiver(t);
  const { page, shop } = await install(t, '<script type="module" src="/widget.es.js"></script>');
  await page.evaluate(() => { document.cookie = "refref-refcode=stale"; });
  await assert.rejects(init(page), /apiUrl/);
  for (const suffix of ["/tracking?", "/tracking#", "/other/../tracking", "//tracking"]) {
    await assert.rejects(init(page, { ...params, apiUrl: api.origin + suffix }), /trusted API origin/);
  }
  assert.deepEqual(api.posts, []);
  assert.deepEqual(shop.posts, []);
  await init(page, { ...params, apiUrl: `${api.origin}/tracking` });
  await page.evaluate(() => {
    history.replaceState(null, "", "/");
    document.cookie = "refref-refcode=stored";
  });
  await init(page, { ...params, apiUrl: api.origin });
  assert.deepEqual(api.posts, [
    { path: "/tracking/v1/widget/init", auth: "Bearer fixture", body: { productId: "store", refcode: "fresh" } },
    { path: "/v1/widget/init", auth: "Bearer fixture", body: { productId: "store", refcode: "stored" } },
  ]);
  assert.deepEqual(shop.posts, []);
  await init(page, { ...params, apiUrl: "/tracking" });
  assert.deepEqual(shop.posts, [
    { path: "/tracking/v1/widget/init", auth: "Bearer fixture", body: { productId: "store", refcode: "stored" } },
  ]);
});

test("classic invalid IDs supersede live and pending links; rejected designs stay scoped", async (t) => {
  const { page, shop } = await install(t);
  const snapshot = () => page.evaluate(() => window.RefRef.getConfig());
  await init(page);
  const launcher = page.getByTestId("refref-widget-trigger");
  await launcher.waitFor();
  assert.deepEqual(await snapshot(), design);
  await page.evaluate(() => window.RefRef.open());
  await page.getByRole("heading", { name: design.title }).waitFor();
  assert.equal(await page.getByLabel("Your referral link").inputValue(), design.referralLink);
  await assert.rejects(init(page, { ...params, participantId: " " }), /Invalid classic/);
  assert.equal(await launcher.count(), 0);
  assert.deepEqual(await snapshot(), { ...design, referralLink: "" });
  const started = page.waitForRequest((req) => req.method() === "POST");
  const late = init(page, { ...params, token: "late" });
  await started;
  await assert.rejects(init(page, { ...params, productId: "" }), /Invalid classic/);
  shop.release();
  await late;
  assert.equal(await launcher.count(), 0);
  assert.equal((await snapshot()).referralLink, "");
  assert.equal(shop.posts.length, 2);
  await init(page);
  const incomplete = { ...params, token: "incomplete" };
  await assert.rejects(init(page, incomplete), /Invalid classic widget response/);
  assert.deepEqual(await snapshot(), { ...design, referralLink: "" });
  assert.equal(await page.getByRole("dialog").count(), 0);
  await assert.rejects(init(page, { ...incomplete, productId: "other" }), /Invalid classic widget response/);
  assert.notEqual((await snapshot()).title, design.title);
  await init(page);
  await assert.rejects(init(page, { ...incomplete, apiUrl: shop.origin }), /Invalid classic widget response/);
  assert.notEqual((await snapshot()).title, design.title);
  await assert.rejects(init(page, { ...params, token: undefined }), /401/);
  assert.equal(await launcher.count(), 0);
});

test("classic preload and repeated open preserve the dialog; clipboard distinguishes Instagram and link only", async (t) => {
  const { page, shop } = await install(t, `<script>window.RefRef = [["setConfig", {title:"Queued"}], ["open"]]</script>
    <script src="/widget.js"></script>`);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: shop.origin });
  assert.deepEqual(await page.evaluate(() => {
    const api = window.RefRef;
    const state = [api.getConfig().title, api.isOpen];
    api.push(["toggle"]);
    state.push(api.isOpen);
    api.open();
    state.push(api.isOpen);
    api.push(["close"]);
    api.setConfig({ title: "Direct" });
    return [...state, api.isOpen, api.getConfig().title];
  }), ["Queued", true, false, true, false, "Direct"]);
  await init(page);
  const launcher = page.getByTestId("refref-widget-trigger");
  const dialog = page.locator('[data-refref-portal] [role="dialog"]');
  await launcher.click();
  await dialog.waitFor();
  await launcher.click();
  assert.equal(await page.evaluate(() => window.RefRef.isOpen), true);
  const instagram = dialog.getByRole("button", { name: "Share on Instagram" });
  const copy = dialog.getByRole("button", { name: "Copy referral link to clipboard" });
  await instagram.click();
  await dialog.getByRole("status").filter({ hasText: "Copied" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `Вместе & Чай ${design.referralLink}`);
  await copy.click();
  await dialog.getByRole("button", { name: "Copied to clipboard" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), design.referralLink);
  await page.goto(`${shop.origin}/denied`);
  await init(page);
  await launcher.click();
  await copy.click();
  await instagram.click();
  assert.equal(await dialog.locator("textarea").inputValue(), `Вместе & Чай ${design.referralLink}`);
  assert.equal(await dialog.getByRole("button", { name: "Copied to clipboard" }).count(), 0);
  assert.equal(await dialog.locator('[aria-live="polite"]').textContent(), "");
  const link = dialog.getByLabel("Your referral link");
  await link.focus();
  assert.equal(await link.evaluate((field) => field.value.slice(field.selectionStart, field.selectionEnd)), design.referralLink);
});

test("native preload survives an invalid launcher and the same launcher still toggles", async (t) => {
  const { page, shop } = await install(t, `<script>window.RefRef = [["setConfig", {launcher:{position:"top-left"}}],
    ["init", {token:"demo",demo:true}], ["open"]]</script><script src="/native.js"></script>
    <script>
      window.RefRef.setConfig({title:"Queued from a blocking script"});
      window.RefRef.push(["toggle"]);
      window.RefRef.toggle();
    </script><button id="outside">Shop</button>`);
  const launcher = page.getByTestId("refref-widget-trigger");
  await page.getByRole("dialog").waitFor();
  assert.equal(await page.evaluate(() => window.RefRef.getConfig().title), "Queued from a blocking script");
  await launcher.click();
  assert.equal(await page.evaluate(() => window.RefRef.isOpen), false);
  await launcher.click();
  assert.equal(await page.evaluate(() => window.RefRef.isOpen), true);
  await page.locator("#outside").click();
  assert.equal(await page.evaluate(() => window.RefRef.isOpen), false);
  await launcher.press("Enter");
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => window.RefRef.isOpen), false);
  assert.equal(await launcher.evaluate(button => button.matches(":focus")), true);
  assert.deepEqual(shop.posts, []);
});
