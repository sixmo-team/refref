import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import worker from "../src/index.ts";
import { nodeAsset } from "../src/server.ts";

async function fixtures(t) {
  const root = await mkdtemp(join(import.meta.dirname, "assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "classic/direct"), { recursive: true });
  await mkdir(join(root, "app"));
  for (const [file, text] of Object.entries({
    "attribution.v1.js": "native capture",
    "widget.v1.js": "native init",
    "classic/attribution.v1.js": "classic form",
    "classic/widget.v1.js": "F init",
    "classic/direct/widget.v1.js": "B init",
    "app/widget.html": "native page",
    "app/widget-Ab3.js": "native chunk",
    "app/widget.js.map": "private sources",
    "_headers": "/app/*\n  Referrer-Policy: no-referrer\n  Content-Security-Policy: default-src 'none'\n",
  })) await writeFile(join(root, file), text);

  const node = async (url, method = "GET", headers = {}) => {
    const result = await nodeAsset({ url, method, headers }, root);
    return new Response(result.body, result);
  };
  const bindingRequests = [];
  const ASSETS = {
    async fetch(request) {
      bindingRequests.push(request);
      const file = new URL(request.url).pathname;
      return new Response(await readFile(join(root, "classic", file)), {
        headers: { "Cache-Control": "immutable", ETag: '"stale"', "Set-Cookie": "private" },
      });
    },
  };
  const edge = (path, method = "GET", headers = {}) => worker.fetch(
    new Request(`https://worker.test${path}`, { method, headers }), { ASSETS },
  );
  return { root, node, edge, bindingRequests };
}

test("aliases never cross native, classic and direct distributions", async (t) => {
  const { node, edge, bindingRequests, root } = await fixtures(t);
  for (const name of ["widget", "attribution"]) {
    const classic = name === "widget" ? "F init" : "classic form";
    for (const alias of [`/${name}.js`, `/${name}.v1.js`, `/${name}.latest.js`, `/scripts/${name}.js`, `/${name}.classic.v1.js`]) {
      const native = await node(alias);
      if (alias.includes(".classic.")) assert.equal(native.status, 404);
      else assert.equal(await native.text(), name === "widget" ? "native init" : "native capture");
      const partner = await node(`/classic${alias}?q=ignored`);
      const workerResponse = await edge(`${alias}?token=sensitive`, "GET", { cookie: "private", authorization: "Bearer private", "x-api-key": "key" });
      assert.equal(await partner.text(), classic);
      assert.equal(await workerResponse.text(), classic);
      assert.equal(workerResponse.headers.get("etag"), partner.headers.get("etag"));
      assert.equal(workerResponse.headers.has("set-cookie"), false);
      const request = bindingRequests.at(-1);
      assert.equal(request.url, `https://worker.test/${name}.v1.js`);
      assert.deepEqual([...request.headers], []);
      const direct = await node(`/classic/direct${alias}`);
      if (name === "widget") assert.equal(await direct.text(), "B init");
      else assert.equal(direct.status, 404);
    }
  }
  await rm(join(root, "classic/direct"), { recursive: true });
  assert.equal((await node("/classic/direct/widget.js")).status, 404);
  const count = bindingRequests.length;
  for (const path of ["/", "/direct/widget.v1.js", "/classic/widget.js", "/app/widget", "/_headers", "/widget.js.map", "/scripts/widget.latest.js", "/%77idget.js", "/widget%2Ejs", "//widget.js", "/widget.js/"]) {
    assert.equal((await edge(path)).status, 404, path);
    if (!path.startsWith("/direct/")) assert.equal((await node(`/classic${path}`)).status, 404, path);
  }
  assert.equal(bindingRequests.length, count);
  for (const path of ["/classic/../widget.js", "/classic/%2e%2e/widget.js", "/classic\\widget.js", "/_headers", "/.env", "/app/widget.js.map", "/app/../widget.js", "/direct/widget.v1.js"]) {
    assert.equal((await node(path)).status, 404, path);
  }
  for (const [path, text] of [["/app/widget", "native page"], ["/app/widget.html", "native page"], ["/app/widget-Ab3.js", "native chunk"]]) {
    const response = await node(path);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("content-security-policy"), "default-src 'none'");
    assert.equal(await response.text(), text);
  }
});

test("Node and Worker validators follow bytes, not timestamps or upstream cache metadata", async (t) => {
  const { node, edge, root } = await fixtures(t);
  const file = join(root, "classic/widget.v1.js");
  for (const [request, path] of [[node, "/classic/widget.js"], [edge, "/widget.js"]]) {
    const modified = new Date("2026-01-01T00:00:00Z");
    await writeFile(file, "first");
    await utimes(file, modified, modified);
    const preflight = await request(path, "OPTIONS");
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-methods"), /GET, HEAD/);
    assert.match(preflight.headers.get("access-control-allow-headers"), /if-none-match/i);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.equal((await request(path, "POST")).status, 405);
    const initial = await request(path);
    const tag = initial.headers.get("etag");
    assert.match(tag, /^"[^"]+"$/);
    assert.equal(await initial.text(), "first");
    const head = await request(path, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "5");
    assert.equal(await head.text(), "");
    const hit = await request(path, "GET", { "if-none-match": `"other", W/${tag}` });
    assert.equal(hit.status, 304);
    assert.equal(await hit.text(), "");
    for (const response of [initial, head, hit]) {
      assert.equal(response.headers.get("etag"), tag);
      assert.equal(response.headers.get("cache-control"), "no-cache");
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      assert.match(response.headers.get("content-type"), /javascript/);
    }
    assert.equal((await request(path, "HEAD", { "if-none-match": "*" })).status, 304);
    await writeFile(file, "other");
    await utimes(file, modified, modified);
    const headers = { "if-modified-since": modified.toUTCString() };
    const fresh = await request(path, "GET", { ...headers, "if-none-match": tag });
    assert.equal(fresh.status, 200);
    assert.notEqual(fresh.headers.get("etag"), tag);
    assert.equal(await fresh.text(), "other");
    assert.equal((await request(path, "GET", headers)).status, 200);
  }
});

test("a missing or redirecting binding is not retried on another origin", async () => {
  const unavailable = await worker.fetch(new Request("https://worker.test/widget.js"), {
    ASSETS: { fetch: async () => { throw new Error("private binding details"); } },
  });
  assert.equal(unavailable.status, 502);
  assert.equal(await unavailable.text(), "");
  for (const status of [404, 302, 500]) {
    const response = await worker.fetch(new Request("https://worker.test/widget.js"), {
      ASSETS: { fetch: async () => new Response("private upstream error", { status, headers: { Location: "https://else.test" } }) },
    });
    assert.equal(response.status, status === 404 ? 404 : 502);
    assert.equal(response.headers.has("location"), false);
    assert.equal(await response.text(), "");
  }
});
