// After P02 admission and build:release only. No registry access or workspace links.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "packages/attribution-script");
const name = "@refref/attribution-script";
const require = createRequire(join(source, "package.json"));
const manifest = async (dir) => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));

async function unpack(t, cwd) {
  const dir = await mkdtemp(join(tmpdir(), "attribution-consumer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.ok(!dir.startsWith(`${root}/`), "TMPDIR must be outside the checkout");
  execFileSync("pnpm", ["pack", "--pack-destination", dir], {
    cwd,
    env: { ...process.env, COREPACK_ENABLE_NETWORK: "0", npm_config_offline: "true", npm_config_ignore_scripts: "true" },
    stdio: "inherit",
  });
  const archives = (await readdir(dir)).filter((file) => file.endsWith(".tgz"));
  assert.equal(archives.length, 1);
  const pkg = join(dir, "node_modules", name);
  await mkdir(pkg, { recursive: true });
  execFileSync("tar", ["-xzf", join(dir, archives[0]), "--strip-components=1", "-C", pkg]);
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
  const ts = join(source, "node_modules/typescript");
  execFileSync(process.execPath, [join(ts, (await manifest(ts)).bin.tsc), "--noEmit", "--strict", "--target", "ES2022", "--module", "NodeNext", "consumer.mts", "consumer.cts"], { cwd: dir, stdio: "inherit" });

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
    await writeFile(join(dir, file), `${loader}\n${setup}\nconst assert = load('node:assert/strict'); const api = ${entry}; ${check} window.close();`);
    execFileSync(process.execPath, [file], { cwd: dir, stdio: "inherit", timeout: 10000 });
  }
}

test("packedBrowser: native, classic subpath and independent classic root", async (t) => {
  const combined = await unpack(t, source);
  const standalone = await unpack(t, join(source, "dist/classic"));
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

test("formExtensions: parser-loaded UMD, real Chromium submission and last-moment destination change", async (t) => {
  const { chromium } = createRequire(join(root, "apps/api/package.json"))("playwright");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const bundle = await readFile(join(source, "dist/classic/attribution-script.umd.js"));
  const submissions = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/attribution.classic.v1.js") {
      res.writeHead(200, { "content-type": "application/javascript" }).end(bundle);
    } else if (req.url === "/?refcode=fresh&refref_handoff=unused") {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "refref-refcode=old; Path=/" }).end(`<!doctype html>
        <head><script src="/attribution.classic.v1.js"></script></head>
        <body><form method="post" action="/submit" data-refref><input type="hidden" name="refcode" value="old"></form>
        <form method="post" action="/submit"></form></body>`);
    } else if (req.url === "/submit" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      submissions.push(new URLSearchParams(body));
      res.writeHead(204).end();
    } else res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const unexpected = [];
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin && ["/", "/submit", "/attribution.classic.v1.js", "/favicon.ico"].includes(url.pathname)) {
      return route.continue();
    }
    if (url.href === "https://outside.example/rejected") return route.fulfill({ status: 204 });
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
  const refused = page.waitForRequest("https://outside.example/rejected");
  await page.evaluate(() => {
    const form = document.forms[2];
    form.action = "https://outside.example/rejected";
    form.submit();
  });
  assert.equal(new URLSearchParams((await refused).postData() ?? "").has("refcode"), false);
  assert.deepEqual(unexpected, []);
});
