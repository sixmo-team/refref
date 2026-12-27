// P02 only: admitted release, classic origin trio, trusted test CA, local
// Wrangler on 8787, and the separately verified historical F widget fixture.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { request } from "node:https";
import { isAbsolute } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { withIsolation } from "../../../scripts/isolation.mjs";

const worker = "http://127.0.0.1:8787";
const digest = (body) => createHash("sha256").update(body).digest("hex");
const config = {
  position: "top-right", icon: "gift", triggerText: "Share", title: "Invite", subtitle: "Friends",
  productName: "Tea", shareMessage: "Try {productName}", logoUrl: "",
  enabledPlatforms: { telegram: true, facebook: true, instagram: false, linkedin: true, twitter: true, email: false, whatsapp: true },
  referralLink: "https://partner.refref.test:4310/r/fresh",
};

// No redirects or permissive TLS. The gateway must serve the bytes itself.
function gateway(ca, url, method, headers) {
  return new Promise((resolve, reject) => {
    const req = request(url, { ca, method, headers, agent: false, signal: AbortSignal.timeout(10_000) }, async (res) => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          assert.ok(size <= 4_000_000);
          chunks.push(chunk);
        }
        resolve({ status: res.statusCode, headers: new Headers(res.headers), body: Buffer.concat(chunks) });
      } catch (error) { reject(error); }
    });
    req.on("error", reject).end();
  });
}

async function checkBundles(t, stand) {
  const { assets, partner, "classic-assets": direct } = stand.origins;
  const ca = await readFile(stand.caFile);
  // The validator matrix alone exceeds one static burst. Pace its probes
  // below the gateway's 10 r/s instead of retrying or accepting a 429.
  let nextProbe = performance.now();
  async function get(url, method = "GET", headers = {}) {
    if (new URL(url).origin !== worker) {
      if (nextProbe > performance.now()) await delay(nextProbe - performance.now());
      nextProbe = performance.now() + 110;
      return gateway(ca, url, method, headers);
    }
    const res = await fetch(url, { method, headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
    return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
  }
  const release = new URL("../../assets/public/", import.meta.url);
  const secrets = Object.entries(process.env).filter(([key, value]) =>
    /(?:SECRET|API_KEY|PRIVATE_KEY|DATABASE_URL|PASSWORD|TOKEN)$/.test(key) && value.length >= 12);
  for (const name of ["widget", "attribution"]) {
    const hashes = new Map();
    for (const [prefix, folder] of [[assets, ""], [`${partner}/assets`, "classic/"], [worker, "classic/"],
      [direct, name === "widget" ? "classic/direct/" : "classic/"]]) {
      const file = `${folder}${name}.v1.js`;
      if (!hashes.has(file)) {
        const bytes = await readFile(new URL(file, release));
        const size = gzipSync(bytes).byteLength;
        assert.ok(size <= 210 * 1024, `${file} exceeds budget`);
        assert.ok(!bytes.includes("sourceMappingURL="), `${file} exposes a source map`);
        for (const [key, secret] of secrets) assert.ok(!bytes.includes(secret), `${file} exposes ${key}`);
        hashes.set(file, digest(bytes));
        t.diagnostic(`${file}: ${size} gzip bytes; sha256 ${digest(bytes)}`);
      }
      const aliases = [`${name}.js`, `${name}.v1.js`, `${name}.latest.js`, `scripts/${name}.js`];
      if (prefix !== assets) aliases.push(`${name}.classic.v1.js`);
      for (const alias of aliases) {
        const url = `${prefix}/${alias}`;
        const res = await get(url);
        assert.equal(res.status, 200, url);
        assert.equal(digest(res.body), hashes.get(file), url);
        assert.match(res.headers.get("content-type"), /javascript/);
        assert.equal(res.headers.get("access-control-allow-origin"), "*");
        assert.equal(res.headers.get("cache-control"), "no-cache");
        assert.equal(res.headers.has("set-cookie"), false);
        const tag = res.headers.get("etag");
        assert.ok(tag);
        const head = await get(url, "HEAD");
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("etag"), tag);
        assert.equal(head.body.length, 0);
        const cached = await get(url, "GET", { "if-none-match": tag });
        assert.equal(cached.status, 304);
        assert.equal(cached.body.length, 0);
        assert.equal(cached.headers.get("access-control-allow-origin"), "*");
        assert.equal((await get(url, "GET", { "if-none-match": '"yesterday"' })).status, 200);
        const preflight = await get(url, "OPTIONS", { origin: stand.origins.app, "access-control-request-method": "GET" });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
      }
    }
    assert.equal(new Set(hashes.values()).size, name === "widget" ? 3 : 2);
  }
  for (const base of [worker, direct, `${partner}/assets`]) {
    for (const path of ["/app/widget", "/direct/widget.v1.js", "/widget.v1.js.map", "/_headers", "/scripts/widget.latest.js"]) {
      assert.equal((await get(base + path)).status, 404, base + path);
    }
  }
  assert.equal((await get(`${assets}/classic/widget.js`)).status, 404);
  assert.equal((await get(`${assets}/widget.classic.v1.js`)).status, 404);
  const page = await get(`${assets}/app/widget`);
  assert.equal(page.status, 200);
  assert.ok(page.headers.get("content-security-policy").includes(`connect-src ${stand.origins.api}`));
}

async function browserContracts(browser, { assets, api, partner, "classic-assets": direct, "classic-api": directApi }, android) {
  const ctx = await browser.newContext({ serviceWorkers: "block" });
  const posts = [];
  const blocked = [];
  const tokens = ["fixture-classic-jwt", "fixture-native-jwt", "fixture-refresh-jwt"];
  let html, nativeInit;
  // A fulfilled navigation has no local peer. Chromium then blocks the
  // real loopback scripts as a public → local network transition.
  const shop = createServer((req, res) => {
    if (req.method !== "GET" || req.url.split("?")[0] !== "/fixture") return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" }).end(html);
  });
  ctx.once("close", () => shop.close());
  shop.listen(0, "127.0.0.1");
  await once(shop, "listening");
  const app = `http://127.0.0.1:${shop.address().port}`;
  const play = Promise.withResolvers();
  let retryCapture = true;
  const delayed = Promise.withResolvers();
  async function intercept(route) {
    const req = route.request();
    const url = new URL(req.url());
    const { authorization, ...headers } = await req.allHeaders();
    const publicFields = JSON.stringify([url.origin, url.pathname, url.search, headers, req.postData()]);
    if (tokens.some((token) => publicFields.includes(token))) blocked.push("token outside Authorization");
    if (url.origin === app && url.pathname === "/fixture") return route.continue();
    if (url.origin === "https://play.google.com") {
      play.resolve(url);
      return route.abort();
    }
    if (req.method() === "GET" && ([assets, direct].includes(url.origin) ||
      (url.origin === partner && url.pathname.startsWith("/assets/")))) return route.continue();
    const classic = req.url() === `${partner}/tracking/v1/widget/init` || req.url() === `${directApi}/v1/widget/init`;
    if (nativeInit && url.origin === api && ["/v1/widget/referrals", "/v1/widget/rewards"].includes(url.pathname)) {
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization" };
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      assert.equal(req.method(), "GET");
      assert.equal(authorization, `Bearer ${tokens[1]}`);
      return route.fulfill({ headers, json: { items: [], nextCursor: null,
        summary: { referralCount: 0, rewardCount: 0, earned: [], latestRewardAt: null } } });
    }
    if (!classic && ![`${api}/v1/widget/init`, `${api}/v1/capture`].includes(req.url())) {
      blocked.push("unapproved destination");
      return route.abort();
    }
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "POST" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    assert.equal(req.method(), "POST");
    const body = req.postData() && req.postDataJSON();
    posts.push({ url: req.url(), authorization, body });
    if (url.pathname === "/v1/capture") {
      if (retryCapture) { retryCapture = false; return route.fulfill({ status: 429, headers: cors }); }
      return route.fulfill({ headers: cors, json: { handle: "hdl_phone", app: { androidRedirect: true, playPackageName: "test.refref" } } });
    }
    if (!classic) return nativeInit ? route.fulfill({ headers: cors, json: nativeInit }) :
      route.fulfill({ status: 401, headers: cors, json: {} });
    if (body.productId === "first") await delayed.promise;
    return route.fulfill({ headers: cors, json: { ...config, title: body.productId } });
  }
  await ctx.route("**/*", intercept);
  const page = await ctx.newPage();
  for (const base of [`${partner}/assets`, direct]) {
    html = `<script src="${base}/attribution.classic.v1.js"></script>
      <script>window.RefRef = [["open"]]</script><script src="${base}/widget.classic.v1.js"></script><body></body>`;
    await page.goto(`${app}/fixture?refcode=fresh&apiUrl=https://else.test`);
    assert.equal(await page.evaluate(() => window.RefRefAttribution.getCode()), "fresh");
    await page.evaluate(() => { document.body.innerHTML = "<div><form data-refref></form></div>"; });
    assert.equal(await page.locator('form input[name="refcode"]').inputValue(), "fresh");
    const apiUrl = base === direct ? undefined : `${partner}/tracking`;
    assert.equal(await page.evaluate(async ({ apiUrl, token }) => {
      const params = { apiUrl, token, participantId: "local-only" };
      const queuedOpen = window.RefRef.isOpen;
      window.RefRef.push(["close"]);
      await window.RefRef.init({ ...params, productId: "store" });
      return queuedOpen && !window.RefRef.isOpen && window.RefRef.getConfig().title === "store";
    }, { apiUrl, token: tokens[0] }), true);
    assert.deepEqual(posts.splice(0), [{ url: `${apiUrl ?? directApi}/v1/widget/init`, authorization: `Bearer ${tokens[0]}`, body: { productId: "store", refcode: "fresh" } }]);
    await page.evaluate(() => window.RefRef.open());
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.getByRole("link", { name: "Powered by RefRef" }).count(), 0);
    await page.evaluate(() => window.RefRef.close());
  }
  const pending = page.waitForRequest((r) => r.method() === "POST" && r.postDataJSON().productId === "first");
  const first = page.evaluate(() => window.RefRef.init({ productId: "first", participantId: "one" }));
  await pending;
  await page.evaluate(() => window.RefRef.init({ productId: "second", participantId: "two" }));
  delayed.resolve();
  await first;
  assert.equal(await page.evaluate(() => window.RefRef.getConfig().title), "second");
  assert.equal(posts.splice(0).length, 2);

  html = `<script src="${assets}/attribution.js"></script><script src="${assets}/widget.js"></script>`;
  await page.goto(`${app}/fixture?refcode=ignored`);
  await page.evaluate(async () => {
    await window.RefRefAttribution.capture();
    await window.RefRef.init({ token: "unused", demo: true });
  });
  assert.deepEqual(posts, []);
  await page.addInitScript((fresh) => {
    window.bridgeRequests = [];
    window.RefRefNative = { postMessage(message) {
      window.bridgeRequests.push(JSON.parse(message).type);
      window.RefRefApp.setToken(fresh);
    } };
  }, tokens[2]);
  await page.goto(`${assets}/app/widget#token=${tokens[1]}`);
  await page.getByText("Your session ended.").waitFor();
  assert.equal(new URL(page.url()).hash, "");
  assert.deepEqual(await page.evaluate(() => window.bridgeRequests), ["refref:token"]);
  assert.deepEqual(posts.splice(0), tokens.slice(1).map((token) => ({ url: `${api}/v1/widget/init`, authorization: `Bearer ${token}`, body: null })));

  await page.goto(`${app}/fixture`);
  await page.evaluate(() => window.RefRef.init({ token: "unused", demo: true }));
  const defaults = await page.evaluate(() => window.RefRef.getConfig());
  for (const history of [false, true]) for (const showBranding of [false, true]) {
    const identity = { projectId: "store", participantId: "buyer", referralLinks: [] };
    const shown = { programId: "friends", latestRewardAt: null, showBranding,
      brand: { name: "Tea", logoUrl: null, logoDarkUrl: null, iconUrl: null, color: null },
      widgetConfig: { ...defaults, showBadge: showBranding, referralLink: history ? "" : `${app}/invite` } };
    nativeInit = history ? { ...identity, status: "not_enrolled", history: shown } :
      { ...identity, ...shown, status: "enrolled", enrollmentId: "member", offer: { referrer: [], referee: [] },
        referralLinks: [{ refCodeId: "one", refCode: "tea", url: shown.widgetConfig.referralLink }] };
    for (const webView of [false, true]) {
      if (webView) await page.goto(`${assets}/app/widget#token=${tokens[1]}`);
      else {
        await page.goto(`${app}/fixture`);
        await page.evaluate(async token => { await window.RefRef.init({ token }); window.RefRef.open(); }, tokens[1]);
      }
      await page.getByText("Tea", { exact: true }).first().waitFor();
      const badge = page.getByRole("link", { name: "Powered by RefRef" });
      assert.equal(await badge.count(), Number(showBranding));
      if (showBranding) {
        assert.equal(await badge.getAttribute("href"), "https://refref.ai/?utm_source=widget&utm_medium=badge");
        assert.equal(await badge.getAttribute("rel"), "noreferrer");
        assert.equal(await badge.getAttribute("target"), webView ? null : "_blank");
      }
      assert.equal(await page.locator('link[rel=preconnect][href*="refref.ai"]').count(), 0);
      assert.deepEqual(posts.splice(0), [{ url: `${api}/v1/widget/init`, authorization: `Bearer ${tokens[1]}`, body: null }]);
    }
  }
  nativeInit = undefined;

  const mobile = await browser.newPage({ ...android, serviceWorkers: "block" });
  await mobile.route("**/*", intercept);
  const capture = () => mobile.evaluate(() => {
    history.replaceState(null, "", "/fixture?refref_handoff=handoff");
    return window.RefRefAttribution.capture();
  });
  html = `<script src="${assets}/attribution.js" data-mobile="off"></script>`;
  await mobile.goto(`${app}/fixture`);
  await capture();
  assert.equal(new URL(mobile.url()).searchParams.get("refref_handoff"), "handoff");
  await capture();
  assert.equal(new URL(mobile.url()).search, "");
  assert.equal(await mobile.evaluate(() => document.cookie.includes("refref_handle=hdl_phone")), true);
  html = `<script src="${assets}/attribution.js"></script>`;
  await mobile.goto(`${app}/fixture`);
  await Promise.all([mobile.waitForRequest(/^https:\/\/play\.google\.com\//), capture()]);
  assert.equal((await play.promise).searchParams.get("referrer"), "refref_handle=hdl_phone");
  assert.equal(posts.length, 3);
  await mobile.close();
  assert.deepEqual(blocked, []);
  await ctx.close();
}

async function consoleImages(browser, { app, auth, assets }) {
  const page = await browser.newPage({ serviceWorkers: "block" });
  try {
    // Keep the unauthenticated Console document and its real gateway CSP
    // in place, before the SPA can navigate to the sign-in page.
    await page.route("**/*.js", route => route.abort());
    const response = await page.goto(app);
    assert.equal(response.status(), 200);
    const result = await page.evaluate(async ({ assets, auth }) => {
      const rejected = new Promise(resolve => {
        const deadline = setTimeout(() => resolve(false), 3000);
        document.addEventListener("securitypolicyviolation", event => {
          if (event.effectiveDirective === "img-src" && event.blockedURI.startsWith(auth)) {
            clearTimeout(deadline);
            resolve(true);
          }
        });
      });
      async function decode(origin) {
        const image = new Image();
        image.src = `${origin}/logo.svg`;
        try { await image.decode(); return image.naturalWidth > 0; }
        catch { return false; }
      }
      return Promise.all([decode(assets), decode(auth), rejected]);
    }, { assets, auth });
    assert.deepEqual(result, [true, false, true]);
  } finally { await page.close(); }
}

// No route interception or Console CSP: both the recipient and the forbidden
// destination are real loopback listeners. The browser loads released U bytes.
async function nativeRecipients(browser, { assets }, iphone) {
  const foreign = [];
  const captures = [];
  const unexpected = [];
  const sink = createServer((req, res) => {
    foreign.push([req.method, req.url]);
    res.writeHead(204, { "Access-Control-Allow-Origin": "*" }).end();
  });
  let base, status = 307, brand, showBranding = false;
  const merchant = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/landing") {
      res.setHeader("Content-Type", "text/html");
      return res.end(`<link rel="icon" href="data:,"><script src="${assets}/attribution.js" data-api-url="${base}"></script>`);
    }
    if (req.method !== "POST" || req.url !== "/v1/capture") {
      unexpected.push([req.method, req.url]);
      return res.writeHead(404).end();
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    captures.push({ body, referer: req.headers.referer, cookie: req.headers.cookie });
    if (status !== 200) return res.writeHead(status, { Location: `${destination}/redirect` }).end();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      handle: "hdl_ios", app: { iosInterstitial: true, appStoreId: "12345", showBranding, brand },
    }));
  });
  const listen = async server => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${server.address().port}`;
  };
  let destination;
  try {
    destination = await listen(sink);
    const origin = await listen(merchant);
    const page = await browser.newPage({ ...iphone, serviceWorkers: "block" });
    try {
      const capture = () => page.evaluate(async () => {
        history.replaceState(null, "", "/landing?refref_handoff=handoff");
        await window.RefRefAttribution.capture();
        return new URL(location.href).search;
      });
      page.on("request", req => {
        if (![origin, assets].includes(new URL(req.url()).origin)) unexpected.push([req.method(), req.url()]);
      });
      for (base of ["", `${destination}/private`, "javascript:alert(1)"]) {
        await page.goto(`${origin}/landing`);
        assert.equal(await capture(), "?refref_handoff=handoff");
        assert.deepEqual(captures, []);
      }
      base = origin;
      await page.goto(`${origin}/landing`);
      await page.evaluate(() => { document.cookie = "merchant=private; Path=/"; });
      for (status of [307, 308]) {
        assert.equal(await capture(), "?refref_handoff=handoff");
        assert.deepEqual(captures.splice(0), [{
          body: JSON.stringify({ handoffToken: "handoff" }), referer: undefined, cookie: undefined,
        }]);
        assert.deepEqual(foreign, []);
      }
      status = 200;
      for (const [scheme, images] of [
        ["light", { logoUrl: `${destination}/light.png` }],
        ["dark", { logoUrl: `${assets}/logo.svg`, logoDarkUrl: `${destination}/dark.png` }],
        ["light", { iconUrl: `${destination}/icon.png` }],
      ]) {
        brand = { name: "Tea", ...images };
        await page.emulateMedia({ colorScheme: scheme });
        assert.equal(await capture(), "");
        const dialog = page.getByRole("dialog");
        await dialog.getByText("Get Tea on the App Store").waitFor();
        assert.equal(await dialog.locator(`img[src^="${destination}"], source[srcset*="${destination}"]`).count(), 0);
        await dialog.getByText("Continue on the website").click();
      }
      assert.equal(captures.length, 3);
      await page.evaluate(async () => {
        history.replaceState(null, "", "/landing?refref_handoff=opt-in");
        window.grant = new AbortController();
        await window.RefRefAttribution.capture(window.grant.signal);
      });
      const prompt = page.getByRole("dialog");
      await prompt.waitFor();
      assert.equal(captures.length, 4);
      assert.ok((await page.context().cookies(origin)).some(c => c.name === "refref_handle" && c.value === "hdl_ios"));
      await page.evaluate(() => window.grant.abort());
      await prompt.waitFor({ state: "detached" });
      const remaining = await page.context().cookies(origin);
      assert.ok(!remaining.some(c => c.name === "refref_handle"));
      assert.ok(remaining.some(c => c.name === "merchant" && c.value === "private"));
      brand = { name: "Tea" };
      for (showBranding of [true, false]) {
        assert.equal(await capture(), "");
        await prompt.waitFor();
        const badge = prompt.getByRole("link", { name: "Powered by RefRef" });
        assert.equal(await badge.count(), Number(showBranding));
        if (showBranding) {
          assert.equal(await badge.getAttribute("href"), "https://refref.ai");
          assert.match(await badge.getAttribute("rel"), /\bnoreferrer\b/);
        }
        await prompt.getByText("Continue on the website").click();
      }
    } finally { await page.close(); }
    assert.deepEqual(unexpected, []);
    assert.deepEqual(foreign, []);
  } finally {
    merchant.close();
    sink.close();
  }
}

// Playwright routing disables HTTP caching. This separate context instead
// uses a loopback-only origin with CSP, a real cache and an actual POST sink.
async function historicalCache(browser) {
  const file = process.env.REFREF_TEST_F_WIDGET;
  assert.ok(file && isAbsolute(file), "Supply the reviewed historical F UMD outside the checkout");
  const old = await readFile(file);
  assert.equal(digest(old), process.env.REFREF_TEST_F_WIDGET_SHA256);
  const current = await readFile(new URL("../../assets/public/classic/widget.v1.js", import.meta.url));
  assert.notEqual(digest(old), digest(current));
  const loads = [];
  const posts = [];
  let updated = false;
  const server = createServer(async (req, res) => {
    if (req.url.startsWith("/install?")) {
      const name = req.url.endsWith("new") ? "widget.classic.v1.js" : "widget.v1.js";
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'self'; base-uri 'none'; form-action 'none'" });
      return res.end(`<script src="/assets/${name}"></script>`);
    }
    if (["/assets/widget.v1.js", "/assets/widget.classic.v1.js"].includes(req.url)) {
      loads.push(req.url);
      res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": updated ? "no-cache" : "public, max-age=31536000, immutable" });
      return res.end(updated ? current : old);
    }
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      posts.push([req.url, JSON.parse(body)]);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(config));
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    for (const phase of ["old", "warm", "new"]) {
      await page.goto(`http://127.0.0.1:${server.address().port}/install?${phase}`);
      await page.evaluate(() => window.RefRef.init({ productId: "store", participantId: "local" }));
      assert.deepEqual(posts.splice(0), [["/tracking/v1/widget/init", { productId: "store" }]]);
      updated = true;
    }
    assert.deepEqual(loads, ["/assets/widget.v1.js", "/assets/widget.classic.v1.js"]);
    await page.close();
  } finally { server.close(); }
}

test("isolated asset delivery: U, F, B, Worker, WebView and pre-upgrade cache", { timeout: 900_000 }, async (t) => {
  await withIsolation({ project: `assets-${randomUUID()}`, mail: "off", webhook: false, classic: true }, async (stand) => {
    await t.test("release bytes, aliases and validators", () => checkBundles(t, stand));
    const { chromium, devices } = await import("playwright");
    const browser = await chromium.launch();
    try {
      await t.test("installed UMDs choose their own protocol", () => browserContracts(browser, stand.origins, devices["Pixel 7"]));
      await t.test("Console decodes only approved asset logos", () => consoleImages(browser, stand.origins));
      await t.test("native capture refuses credential redirects and foreign iOS images", () =>
        nativeRecipients(browser, stand.origins, devices["iPhone 13"]));
      await t.test("existing F cache and distinct installation URL", () => historicalCache(browser));
    } finally { await browser.close(); }
    await stand.trace();
  });
});
