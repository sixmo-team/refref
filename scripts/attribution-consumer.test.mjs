// After P02 admission and build:release only. No registry access or workspace links.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { packClassic } from "./pack-classic.mjs";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "packages/attribution-script");
const name = "@refref/attribution-script";
const require = createRequire(join(source, "package.json"));
const manifest = async (dir) => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));

async function install(t, classic) {
  const dir = await mkdtemp(join(tmpdir(), "attribution-consumer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.ok(!dir.startsWith(`${root}/`), "TMPDIR must be outside the checkout");
  const env = { ...process.env, COREPACK_ENABLE_NETWORK: "0", npm_config_offline: "true", npm_config_ignore_scripts: "true" };
  const noSwitch = "--config.manage-package-manager-versions=false";
  let archive;
  if (classic) {
    archive = packClassic(source, dir);
  } else {
    execFileSync("pnpm", ["pack", noSwitch, "--pack-destination", dir], {
      cwd: source, env, stdio: "inherit",
    });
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
  const pkg = join(dir, "node_modules", name);
  const packed = await manifest(pkg);
  assert.equal(packed.name, name);
  assert.equal(packed.private, true);
  assert.deepEqual(packed.dependencies ?? {}, {});
  for (const file of await readdir(pkg, { recursive: true })) {
    assert.doesNotMatch(file, /\.map$/);
  }
  return dir;
}

async function consume(dir, specifier, classic) {
  // Separate programs: Window.RefRefAttribution represents one protocol per page.
  const usage = classic ? `
    const code: string | undefined = attribution.getCode();
    window.RefRefAttribution.attachTo(document.createElement("form"));
    attribution.attachToAll(); attribution.stopObserver(); attribution.startObserver();
    attribution.setConsent(true); attribution.rescan(); attribution.teardown(); attribution.restart();
    // @ts-expect-error a classic arrival cannot exchange a handoff
    attribution.capture();` : `
    const pending: Promise<void> = attribution.capture();
    window.RefRefAttribution.capture();
    // @ts-expect-error a native handle is not a referral code
    attribution.getCode();`;
  await writeFile(join(dir, "consumer.mts"), `import attribution from '${specifier}';${usage}`);
  await writeFile(join(dir, "consumer.cts"), `import attribution = require('${specifier}');${usage}`);
  execFileSync(join(source, "node_modules/.bin/tsc"), ["--noEmit", "--strict", "--target", "ES2022", "--module", "NodeNext", "consumer.mts", "consumer.cts"], { cwd: dir, stdio: "inherit" });

  // Each consumer loads the real packed entry with a fresh DOM. The DOM harness
  // belongs to the test, not to the package or the consumer's module graph.
  const setup = `
    const { JSDOM } = load(${JSON.stringify(require.resolve("jsdom"))});
    const { window } = new JSDOM('<form data-refref></form>', {url:'https://shop.example/?refcode=fresh'});
    Object.assign(globalThis, { window, document: window.document });
    for (const key of ['HTMLFormElement', 'HTMLInputElement', 'Element', 'HTMLElement', 'Node', 'MutationObserver', 'FormData', 'location']) globalThis[key] = window[key];
    globalThis.fetch = () => { throw new Error('unexpected network'); };
  `;
  for (const esm of [false, true]) {
    const loader = esm
      ? `import {createRequire} from 'node:module'; const load = createRequire(import.meta.url);`
      : `const load = require;`;
    // Evaluate the entry only after installing the document, as in a browser.
    const entry = esm ? `(await import('${specifier}')).default` : `load('${specifier}')`;
    const check = classic ? `
      assert.equal(api.getCode(), 'fresh');
      assert.deepEqual(new FormData(document.forms[0]).getAll('refcode'), ['fresh']);
      assert.equal(document.cookie, 'refref-refcode=fresh');
      assert.equal(api.capture, undefined);
      api.teardown();` : `
      assert.equal(typeof api.capture, 'function');
      assert.equal(api.getCode, undefined);
      assert.equal(document.cookie, '');
      assert.equal(document.forms[0].elements.length, 0);`;
    const file = esm ? "run.mjs" : "run.cjs";
    await writeFile(join(dir, file), `${loader}
      ${setup}
      (async () => {
        const assert = load('node:assert/strict');
        const api = ${entry};
        if (document.readyState === 'loading') await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, {once:true}));
        ${check}
        window.close();
      })();`);
    execFileSync(process.execPath, [file], { cwd: dir, stdio: "inherit", timeout: 10000 });
  }
}

test("packedBrowser: native, classic subpath and independent classic root", async (t) => {
  const combined = await install(t, false);
  const standalone = await install(t, true);
  const nativeLoader = createRequire(join(combined, "consumer.cjs"));
  const classicLoader = createRequire(join(standalone, "consumer.cjs"));
  const legacy = `${name}/dist/attribution-script.umd.js`;
  const native = await readFile(nativeLoader.resolve(legacy));
  const classic = await readFile(classicLoader.resolve(legacy));
  assert.notDeepEqual(native, classic);
  assert.deepEqual(classic, await readFile(nativeLoader.resolve(`${name}/dist/classic/attribution-script.umd.js`)));
  for (const bundle of [native, classic]) assert.ok(gzipSync(bundle).length <= 210 * 1024);
  await consume(combined, name, false);
  await consume(combined, `${name}/classic`, true);
  await consume(standalone, name, true);
});

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function body(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}

test("mixed UMD: first owner, duplicate loads and final parser configuration", async (t) => {
  const { chromium } = createRequire(join(root, "apps/api/package.json"))("playwright");
  const browser = await chromium.launch({ executablePath: process.env.REFREF_BROWSER });
  t.after(() => browser.close());
  const classic = await readFile(join(source, "dist/classic/attribution-script.umd.js"));
  const native = await readFile(join(source, "dist/attribution-script.umd.js"));
  const captures = [];
  let html;
  const origin = await listen(t, async (req, res) => {
    if (req.url === "/classic.js" || req.url === "/native.js") {
      return res.writeHead(200, { "content-type": "application/javascript" }).end(req.url === "/classic.js" ? classic : native);
    }
    if (req.url === "/v1/capture") {
      captures.push(await body(req));
      return res.writeHead(400).end();
    }
    res.writeHead(200, { "content-type": "text/html" }).end(html);
  });
  const nativeTag = `<script src="/native.js" data-api-url="${origin}"></script>`;
  for (const [first, last] of [["all", "false"], ["false", "all"], ["native", "all"]]) {
    const page = await browser.newPage({ serviceWorkers: "block" });
    const unexpected = [];
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      unexpected.push(url.origin);
      return route.abort();
    });
    html = `<!doctype html><link rel="icon" href="data:,">
      ${first === "native" ? nativeTag : `<script src="/classic.js" data-auto-attach="${first}" data-cookie-options='{"Path":"/wrong"}'></script>`}
      <script>window.first = window.RefRefAttribution; window.early = first.getCode?.()</script>
      <form method="post"></form>
      <script src="/classic.js" data-auto-attach="${last}" data-cookie-options='{"Path":"/landing"}'></script>
      ${nativeTag}${nativeTag}`;
    await page.goto(`${origin}/landing?refcode=fresh&refref_handoff=token`);
    const isNative = first === "native";
    assert.deepEqual((await page.context().cookies()).map(({ name, value, path }) => [name, value, path]),
      isNative ? [] : [["refref-refcode", "fresh", "/landing"]]);
    const result = await page.evaluate(async () => {
      const owner = window.RefRefAttribution;
      await owner.capture?.();
      const late = document.body.appendChild(document.createElement("form"));
      await Promise.resolve();
      const codes = () => [...document.forms].map((form) => new FormData(form).getAll("refcode"));
      const previous = codes();
      owner.setConsent?.(false);
      late.setAttribute("data-refref", "");
      await Promise.resolve();
      return [window.first === owner, window.early, previous, codes(), document.cookie, location.search];
    });
    assert.deepEqual(unexpected, []);
    assert.deepEqual(result, [
      true, isNative ? undefined : "fresh", !isNative && last === "all" ? [["fresh"], ["fresh"]] : [[], []],
      [[], []], "", isNative ? "?refcode=fresh" : "?refcode=fresh&refref_handoff=token",
    ]);
    assert.deepEqual(await page.context().cookies(), []);
    assert.deepEqual(captures.splice(0), isNative ? ['{"handoffToken":"token"}'] : []);
    await page.close();
  }
});

test("Attribution ownership and consent through a real submission", async (t) => {
  const { chromium } = createRequire(join(root, "apps/api/package.json"))("playwright");
  const browser = await chromium.launch({ executablePath: process.env.REFREF_BROWSER });
  t.after(() => browser.close());
  const bundle = await readFile(join(source, "dist/classic/attribution-script.umd.js"));
  const submissions = [];
  const origin = await listen(t, async (req, res) => {
    if (req.url === "/classic.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(bundle);
    if (req.method === "POST") {
      submissions.push(new URLSearchParams(await body(req)).getAll("refcode"));
      return res.writeHead(204).end();
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <script src="/classic.js" data-refref-consent="false" data-cookie-options='{"Max-Age":60}'></script>
      <form method="post" action="/submit" data-refref><input type="hidden" name="refcode" value="merchant"></form>`);
  });
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.clock.install();
  await page.context().addCookies([{ name: "refref-refcode", value: "returning", url: origin }]);
  await page.goto(`${origin}/?refcode=fresh`);
  assert.equal(await page.evaluate(() => document.cookie), "refref-refcode=returning");
  await page.evaluate(() => window.RefRefAttribution.setConsent(false));
  assert.deepEqual(await page.context().cookies(), []);
  async function submit() {
    const response = page.waitForResponse(`${origin}/submit`);
    await page.evaluate(() => document.forms[0].submit());
    await response;
  }
  await submit();
  for (const granted of [true, false, true]) {
    await page.evaluate(value => window.RefRefAttribution.setConsent(value), granted);
    await submit();
  }
  await page.clock.fastForward(61_000);
  await page.evaluate(() => {
    window.RefRefAttribution.teardown();
    window.RefRefAttribution.restart();
  });
  await submit();
  assert.deepEqual(submissions, [["merchant"], ["fresh"], ["merchant"], ["fresh"], ["merchant"]]);
});

test("formExtensions: parser-loaded UMD, real Chromium submission and last-moment destination change", async (t) => {
  const { chromium } = createRequire(join(root, "apps/api/package.json"))("playwright");
  const browser = await chromium.launch({ executablePath: process.env.REFREF_BROWSER });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const bundle = await readFile(join(source, "dist/classic/attribution-script.umd.js"));
  const submissions = [];
  const rejected = [];
  const foreign = await listen(t, async (req, res) => {
    rejected.push(new URLSearchParams(await body(req)));
    res.writeHead(204).end();
  });
  const origin = await listen(t, async (req, res) => {
    if (req.url === "/attribution.classic.v1.js") {
      res.writeHead(200, { "content-type": "application/javascript" }).end(bundle);
    } else if (req.url === "/?refcode=fresh&refref_handoff=unused") {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "refref-refcode=old; Path=/" }).end(`<!doctype html>
        <head><script src="/attribution.classic.v1.js"></script></head>
        <body><form method="post" action="/submit" data-refref><input type="hidden" name="refcode" value="old"></form>
        <form method="post" action="/submit"></form></body>`);
    } else if (req.url === "/submit" && req.method === "POST") {
      submissions.push(new URLSearchParams(await body(req)));
      res.writeHead(204).end();
    } else res.writeHead(404).end();
  });
  const unexpected = [];
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin && ["/", "/submit", "/attribution.classic.v1.js", "/favicon.ico"].includes(url.pathname)) {
      return route.continue();
    }
    if (url.href === `${foreign}/rejected`) return route.continue();
    unexpected.push(url.origin + url.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(`${origin}/?refcode=fresh&refref_handoff=unused`);
  assert.equal(await page.evaluate(() => window.RefRefAttribution.getCode()), "fresh");
  await page.evaluate(() => {
    const container = document.createElement("section");
    container.innerHTML = '<form method="post" action="/submit" data-refref></form>';
    document.body.append(container);
  });
  for (const index of [0, 1, 2]) {
    const received = page.waitForResponse(`${origin}/submit`);
    await page.evaluate((i) => document.forms[i].requestSubmit(), index);
    await received;
  }
  assert.deepEqual(submissions.map((data) => data.getAll("refcode")), [["fresh"], [], ["fresh"]]);
  // Direct submit bypasses submit listeners and runs before mutation delivery.
  for (const scenario of ["action", "reassign", "shadow", "moved"]) {
    const action = `${foreign}/rejected`;
    const received = page.waitForResponse(action);
    await page.evaluate(({ action, scenario }) => {
      const target = document.createElement("form");
      target.method = "post";
      target.innerHTML = `<input name="case" value="${scenario}">`;
      if (scenario === "shadow" || scenario === "moved") {
        const root = document.body.appendChild(document.createElement("section")).attachShadow({ mode: "open" });
        target.id = "checkout";
        if (scenario === "moved") {
          window.RefRefAttribution.attachTo(target);
          root.append(target);
          if (new FormData(target).get("refcode") !== "fresh") throw new Error("Missing code before action change");
          target.action = action;
          target.submit();
          return;
        }
        root.append(target);
        window.RefRefAttribution.attachTo(target);
        const submitter = document.createElement("button");
        submitter.setAttribute("form", target.id);
        submitter.formAction = action;
        root.append(submitter);
        target.requestSubmit(submitter);
        return;
      }
      document.body.append(target);
      if (scenario === "action") window.RefRefAttribution.attachTo(target);
      target.action = action;
      if (scenario === "reassign") {
        target.id = "foreign";
        document.forms[2].querySelector("input").setAttribute("form", target.id);
      }
      target.submit();
    }, { action, scenario });
    await received;
    assert.deepEqual([...rejected.shift()], [["case", scenario]]);
  }
  assert.deepEqual(unexpected, []);
});

test("reassigned merchant controls submit once; native leaves forms and classic storage alone", async (t) => {
  const { chromium } = createRequire(join(root, "apps/api/package.json"))("playwright");
  const browser = await chromium.launch({ executablePath: process.env.REFREF_BROWSER });
  t.after(() => browser.close());
  const classic = await readFile(join(source, "dist/classic/attribution-script.umd.js"));
  const native = await readFile(join(source, "dist/attribution-script.umd.js"));
  const received = [];
  const origin = await listen(t, async (req, res) => {
    if (req.url === "/classic.js" || req.url === "/native.js") {
      return res.writeHead(200, { "content-type": "text/javascript" }).end(req.url === "/classic.js" ? classic : native);
    }
    if (req.method === "POST") {
      received.push([req.url, [...new URLSearchParams(await body(req))]]);
      return res.writeHead(204).end();
    }
    const script = req.url.startsWith("/classic?") ? "classic" : "native";
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "refref-refcode=old; Path=/" }).end(`<!doctype html>
      <link rel="icon" href="data:,"><script src="/${script}.js" data-api-url="${origin}"></script>
      <form data-refref method="post" id="a" action="/a"><input name="elements" disabled>
        <input name="getAttribute" disabled><input name="append" disabled>
        <input name="hasAttribute" disabled><input name="querySelectorAll" disabled><input name="closest" disabled></form>
      <form data-refref method="post" id="b" action="/b"></form>
      <input type="hidden" form="a" name="refcode" value="merchant">`);
  });
  for (const profile of ["native", "classic"]) {
    const page = await browser.newPage({ serviceWorkers: "block" });
    await page.goto(`${origin}/${profile}?refcode=fresh`);
    const [cookie] = await page.context().cookies();
    const isClassic = profile === "classic";
    assert.equal(cookie.name, "refref-refcode");
    assert.equal(cookie.value, isClassic ? "fresh" : "old");
    if (isClassic) assert.ok(cookie.expires > Date.now() / 1000 + 89 * 86400);
    else assert.equal(cookie.expires, -1);
    async function submit(id, expected) {
      const response = page.waitForResponse(`${origin}/${id}`);
      await page.evaluate(name => document.getElementById(name).submit(), id);
      await response;
      assert.deepEqual(received.splice(0), [[`/${id}`, expected ? [["refcode", expected]] : []]]);
    }
    await page.evaluate(() => document.querySelector("input[form]").setAttribute("form", "b"));
    await submit("a", isClassic ? "fresh" : undefined);
    await submit("b", isClassic ? "fresh" : "merchant");
    if (isClassic) {
      await page.evaluate(() => {
        window.RefRefAttribution.stopObserver();
        document.body.insertAdjacentHTML("beforeend", '<form data-refref method="post" id="late" action="/late"></form>');
      });
      await submit("late", undefined);
      await page.evaluate(() => window.RefRefAttribution.attachTo(document.getElementById("late")));
      await submit("late", "fresh");
      await page.evaluate(() => window.RefRefAttribution.setConsent(false));
      await submit("b", "merchant");
    }
    await page.close();
  }
});
