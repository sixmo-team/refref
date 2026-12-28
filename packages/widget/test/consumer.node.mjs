// Run with Node after P02 admission and the production builds only.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { packClassic } from "../../../scripts/pack-classic.mjs";

const source = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const name = "@refref/widget";
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const runNode = promisify(execFile);

async function install(t, standalone) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "widget-consumer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.ok(!dir.startsWith(resolve(source, "../..") + sep), "TMPDIR must be outside the checkout");
  const env = { ...process.env, COREPACK_ENABLE_NETWORK: "0", npm_config_offline: "true", npm_config_ignore_scripts: "true" };
  const noSwitch = "--config.manage-package-manager-versions=false";
  let archive;
  if (standalone) {
    archive = packClassic(source, dir);
  } else {
    execFileSync("pnpm", ["pack", noSwitch, "--pack-destination", dir], { cwd: source, env, stdio: "inherit" });
    const archives = (await readdir(dir)).filter((file) => file.endsWith(".tgz"));
    assert.equal(archives.length, 1);
    archive = join(dir, archives[0]);
  }
  await writeFile(join(dir, "package.json"), JSON.stringify({
    private: true, dependencies: { [name]: `file:${archive}` },
  }));
  execFileSync("pnpm", ["install", "--offline", "--ignore-scripts", "--no-frozen-lockfile", noSwitch], {
    cwd: dir, env, stdio: "inherit",
  });
  const pkg = await realpath(join(dir, "node_modules", name));
  assert.ok(pkg.startsWith(dir + sep), "Widget must resolve within the isolated installation");
  const manifest = await readJson(join(pkg, "package.json"));
  assert.equal(manifest.private, true);
  assert.equal(manifest.name, name);
  for (const group of ["dependencies", "optionalDependencies", "peerDependencies"])
    assert.deepEqual(manifest[group] ?? {}, {}, group);
  for (const field of ["main", "module", "types"]) {
    const file = await stat(join(pkg, manifest[field]));
    assert.ok(file.isFile() && file.size > 0, field);
  }
  for (const file of await readdir(pkg, { recursive: true })) {
    assert.doesNotMatch(file, /\.map$/);
    if (/\.d\.c?ts$/.test(file))
      assert.doesNotMatch(await readFile(join(pkg, file), "utf8"), /@refref\/|node_modules|\.\.\//);
  }
  return dir;
}

async function listen(t) {
  const posts = [];
  const receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    posts.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    res.writeHead(403).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => receiver.close());
  return { origin: `http://127.0.0.1:${receiver.address().port}`, posts };
}

async function consume(t, dir, specifier, classic) {
  const usage = `import '${specifier}';
    import type { RefRefClient } from '${specifier}';
    const api = window.RefRef;
    api.push(['open']);
    if (!Array.isArray(api)) {
      const client: RefRefClient = api;
      const p: Promise<void> = client.init(${classic ? "{productId:'s',participantId:'me'}" : "{token:'me'}"});
      const value: string = api.getConfig().${classic ? "triggerText" : "launcher.text"};
      ${classic ? `const queued: Promise<void> = api.push(["init", { productId: "s", participantId: "me" }]);
      const trigger: string = api.push(["getConfig"]).triggerText;` : ""}
      api.setConfig(${classic ? "{position:'top-left'}" : "{launcher:{position:'edge-left'}}"});
      // @ts-expect-error invalid launcher placement must not widen to string or any
      api.setConfig(${classic ? "{position:'edge-left'}" : "{launcher:{position:'top-left'}}"});
      // @ts-expect-error a different protocol cannot be initialized here
      api.init(${classic ? "{token:'wrong'}" : "{productId:'s',participantId:'wrong'}"});
    }`;
  const tsc = join(source, "node_modules/.bin/tsc");
  const env = { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" };
  const shop = await listen(t);
  const api = await listen(t);
  const apiUrl = api.origin + (classic ? "/tracking" : "");
  const init = { token: "widget-only", ...(classic && { productId: "s", participantId: "me" }) };
  for (const esm of [false, true]) {
    const file = esm ? "usage.mts" : "usage.cts";
    await writeFile(join(dir, file), usage);
    execFileSync(tsc, ["--strict", "--noEmit", "--module", "NodeNext", "--target", "ES2022", "--noUncheckedSideEffectImports", file], { cwd: dir, env, stdio: "inherit" });
    const loader = esm ? `import { createRequire } from 'node:module'; const load = createRequire(import.meta.url);` : "const load = require;";
    const entry = esm
      ? `assert.ok(import.meta.resolve('${specifier}').endsWith('.es.js')); await import('${specifier}');`
      : `assert.ok(load.resolve('${specifier}').endsWith('.cjs')); load('${specifier}');`;
    const js = esm ? "run.mjs" : "run.cjs";
    await writeFile(join(dir, js), `${loader}
      const assert = load('node:assert/strict');
      const { JSDOM } = load(${JSON.stringify(require.resolve("jsdom"))});
      const { window } = new JSDOM('', {url:'${shop.origin}/?refcode=fresh'});
      Object.assign(globalThis, { window, document: window.document, location: window.location });
      for (const key of ['HTMLScriptElement', 'HTMLElement', 'HTMLDivElement', 'Node', 'Element', 'MutationObserver']) globalThis[key] = window[key];
      window.RefRef = [['open']];
      process.exitCode = 1;
      (async () => {
        ${entry}
        if (document.readyState === 'loading') await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, {once:true}));
        const api = window.RefRef;
        assert.equal(api.isOpen, true);
        api.push(['close']);
        assert.equal(api.isOpen, false);
        api.setConfig(${classic ? "{triggerText:'Invite'}" : "{launcher:{text:'Invite'}}"});
        assert.equal(api.getConfig().${classic ? "triggerText" : "launcher.text"}, 'Invite');
        assert.equal(typeof api.getConfig().${classic ? "launcher" : "triggerText"}, 'undefined');
        const options = ${JSON.stringify(init)};
        ${classic ? `await assert.rejects(api.init(options), TypeError);
        api.push(["setConfig", { triggerText: "Ready" }]);
        assert.equal(api.push(["getConfig"]).triggerText, "Ready");
        await assert.rejects(api.push(["init", options]), TypeError);` : ""}
        await assert.rejects(api.init({ ...options, apiUrl: '${apiUrl}' }), /${classic ? "403" : "Failed to initialize widget"}/);
        assert.equal(api.getConfig().referralLink, '');
        window.close();
        process.exitCode = 0;
      })();`);
    await runNode(process.execPath, ["--no-global-search-paths", "--unhandled-rejections=strict", js], {
      cwd: dir, env, timeout: 10000,
    });
    assert.deepEqual(shop.posts, []);
    assert.equal(api.posts.length, 1);
    const { body, ...request } = api.posts.shift();
    assert.deepEqual(request, {
      method: "POST", url: classic ? "/tracking/v1/widget/init" : "/v1/widget/init", auth: "Bearer widget-only",
    });
    assert.deepEqual(classic ? JSON.parse(body) : body, classic ? { productId: "s", refcode: "fresh" } : "");
  }
}

test("packedBrowser: Core root, classic subpath and standalone legacy root load in isolated CJS and ESM hosts", async (t) => {
  const combined = await install(t, false);
  const legacy = await install(t, true);
  const umd = `${name}/dist/widget.umd.js`;
  const native = createRequire(join(combined, "consumer.cjs"));
  const classic = createRequire(join(legacy, "consumer.cjs"));
  const bytes = await readFile(classic.resolve(umd));
  assert.notDeepEqual(bytes, await readFile(native.resolve(umd)));
  assert.deepEqual(bytes, await readFile(native.resolve(`${name}/dist/classic/widget.umd.js`)));
  assert.throws(() => classic.resolve(`${name}/classic`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  await consume(t, combined, name, false);
  await consume(t, combined, `${name}/classic`, true);
  await consume(t, legacy, name, true);
});

const design = {
  position: "top-right", icon: "gift", triggerText: "Подарить другу скидку и получить свою награду",
  productName: "Чай", title: "Приглашение", subtitle: "Делитесь ссылкой", logoUrl: "https://blocked.invalid/logo.svg",
  shareMessage: "Вместе & {productName}", referralLink: "https://partner.example/r/fresh",
  enabledPlatforms: { telegram: true, facebook: true, instagram: true, linkedin: true, twitter: true, email: false, whatsapp: true },
  cssVariables: {
    "--primary": "#123456", "--primary-foreground": "#fff", "--secondary": "#eee", "--secondary-foreground": "#333",
    "--muted": "#def", "--muted-foreground": "#456", "--font-sans": "Source Serif 4, serif", "--radius": "0.5rem",
    "--bad": "url(https://blocked.invalid/)", "--accent": "#123; background:url(https://blocked.invalid/)",
  },
};

test("browser profiles: real UMD, old queue, corners, shared shadow panel, no redirect or foreign owner", async (t) => {
  const { chromium } = createRequire(join(source, "../../apps/api/package.json"))("playwright");
  const browser = await chromium.launch({ executablePath: process.env.REFREF_BROWSER });
  t.after(() => browser.close());
  const readBundle = async (file) => {
    const bytes = await readFile(join(source, "dist", file));
    assert.ok(gzipSync(bytes).length <= 210 * 1024, file);
    return bytes;
  };
  const core = await readBundle("widget.umd.js");
  const classic = await readBundle("classic/widget.umd.js");
  const direct = process.env.CLASSIC_API_ORIGIN;
  const profiles = [
    { bundle: classic, page: "https://partner.example", script: "https://partner.example", base: "https://partner.example/tracking" },
    { bundle: classic, page: "https://shop.example", script: "https://partner.example", apiUrl: "https://partner.example/tracking", base: "https://partner.example/tracking" },
    { bundle: core, page: "https://shop.example", script: "https://assets.example", apiUrl: "https://api.example", base: "https://api.example" },
  ];
  if (direct) {
    const bundle = await readBundle("classic/direct/widget.umd.js");
    assert.notDeepEqual(bundle, classic);
    profiles.push({ bundle, page: "https://shop.example", script: "https://old-assets.example", base: direct });
  }
  for (const profile of profiles) {
    const isCore = profile.bundle === core;
    const context = await browser.newContext({ serviceWorkers: "block" });
    const posts = [], unexpected = [];
    const url = `${profile.base}/v1/widget/init`;
    const options = { token: "only-in-authorization", apiUrl: profile.apiUrl, ...(!isCore && { productId: "s", participantId: "local" }) };
    await context.addCookies([{ name: "secret", value: "private", url }]);
    await context.route("**/*", async (route) => {
      const req = route.request();
      if (req.url().startsWith(`${profile.page}/?`)) return route.fulfill({ contentType: "text/html", body: `<!doctype html><head>
        <base href="https://blocked.invalid/"><script>window.RefRef = [['init', ${JSON.stringify(options)}]]</script>
        <script src="${profile.script}/widget.js"></script></head><body></body>` });
      if (req.url() === `${profile.script}/widget.js`) return route.fulfill({ contentType: "application/javascript", body: profile.bundle });
      if (req.url() === url && req.method() === "POST") {
        posts.push({ headers: await req.allHeaders(), body: req.postData() });
        const headers = { "access-control-allow-origin": "*" };
        if (posts.length === 2) return route.fulfill({ status: 307, headers: { ...headers, location: "https://blocked.invalid/redirect" } });
        return route.fulfill({ headers, json: isCore
          ? { status: "not_enrolled", projectId: "s", participantId: "p", referralLinks: [], history: null }
          : design });
      }
      if (req.url() === url && req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
        "access-control-allow-origin": "*", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "POST",
      } });
      unexpected.push(req.url());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const response = page.waitForResponse(url);
    await page.goto(`${profile.page}/?refcode=fresh&apiUrl=https://blocked.invalid`);
    assert.equal((await response).status(), 200);
    if (!isCore) await page.waitForFunction(() => window.RefRef.getConfig().referralLink !== "");
    await page.evaluate(() => { window.owner = window.RefRef; });
    await page.addScriptTag({ content: (isCore ? classic : core).toString() });
    assert.equal(await page.evaluate(() => window.owner === window.RefRef), true);
    if (!isCore) {
      const button = page.getByTestId("refref-widget-trigger");
      await button.waitFor();
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        for (const [position, icon] of [["top-left", "gift"], ["top-right", "heart"], ["bottom-left", "star"], ["bottom-right", "zap"]]) {
          await page.evaluate(([position, icon]) => window.RefRef.setConfig({ position, icon }), [position, icon]);
          await button.locator(`svg.lucide-${icon}`).waitFor();
          const box = await button.boundingBox();
          assert.equal(Math.round(position.endsWith("right") ? width - box.x - box.width : box.x), 24);
          assert.equal(Math.round(position.startsWith("top") ? box.y : 800 - box.y - box.height), 24);
          assert.equal(await button.innerText(), design.triggerText);
        }
        await button.click();
        const field = page.getByLabel("Your referral link");
        assert.equal(await field.inputValue(), design.referralLink);
        assert.equal(await page.getByText("Powered by RefRef").count(), 0);
        assert.equal(await page.getByRole("tab").count(), 0);
        assert.equal(await field.evaluate((input) => getComputedStyle(input).getPropertyValue("--radius")), "0.5rem");
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await field.waitFor({ state: "hidden" });
      }
    }
    assert.equal(await page.evaluate(async (opts) => {
      try { await window.RefRef.init(opts); return false; } catch { return true; }
    }, options), true);
    assert.equal(posts.length, 2);
    for (const post of posts) {
      assert.equal(post.headers.authorization, "Bearer only-in-authorization");
      assert.equal(post.headers.cookie, undefined);
      assert.equal(post.headers.referer, undefined);
      assert.deepEqual(isCore ? post.body : JSON.parse(post.body), isCore ? null : { productId: "s", refcode: "fresh" });
    }
    assert.deepEqual(unexpected, []);
    await context.close();
  }
});
