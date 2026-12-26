import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { withIsolation } from "./isolation.mjs";

// The TLS trust store here is the installation's ephemeral CA, not the host's.
test("originsAndPrefixes: cold gateway and private services over real TLS", { timeout: 900_000 }, async () => {
  await withIsolation({ project: `gateway-${randomUUID()}`, mail: "smtp", webhook: false, classic: true }, async (stand) => {
    const ca = readFileSync(stand.caFile);
    function get(name, path, headers = {}) {
      const target = new URL(path, stand.origins[name]);
      assert.equal(target.origin, stand.origins[name]);
      return new Promise((resolve, reject) => {
        const req = request(target, { ca, agent: false, headers, servername: target.hostname,
          signal: AbortSignal.timeout(10_000) }, async res => {
          try {
            let body = "";
            res.setEncoding("utf8");
            for await (const chunk of res) {
              body += chunk;
              if (body.length > 4_000_000) throw new Error("Gateway response too large");
            }
            resolve({ status: res.statusCode, headers: res.headers, body });
          } catch (error) { reject(error); }
        });
        req.on("error", reject);
        req.end();
      });
    }
    for (const app of ["auth", "app"]) {
      const index = await get(app, "/");
      assert.equal(index.status, 200);
      assert.equal(index.headers["referrer-policy"], "no-referrer");
      const csp = index.headers["content-security-policy"];
      const theme = index.body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
      assert.ok(theme && csp.includes(`'sha256-${createHash("sha256").update(theme).digest("base64")}'`));
      assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
      assert.match(csp, /frame-ancestors 'none'/);
      const chunk = index.body.match(/<script\b[^>]*\bsrc="(\/[^"?]+\.js)"/)?.[1];
      assert.ok(chunk);
      for (let i = 0; i < 80; i++) assert.equal((await get(app, chunk)).status, 200);
      for (const path of ["/api/unknown", "/ingest/v1", "/v1/nothing", "/api/configure", "/api/reset"])
        assert.equal((await get(app, path)).status, 404);
    }
    for (const name of ["api", "core", "refer"]) {
      const response = await get(name, "/health");
      assert.equal(response.status, 200);
      assert.doesNotMatch(response.headers["content-type"], /html/);
    }
    assert.equal((await get("app", "/", { Host: new URL(stand.origins.auth).host })).status, 421);
    assert.equal((await get("api", "/openapi")).status, 200);
    assert.equal((await get("api", "/tracking/v1/track/purchase")).status, 404);
    const redirect = await get("partner", "/participant-portal/test?step=2");
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.location, `${stand.origins.app}/participant-portal/test?step=2`);
    // B direct URLs and F /assets belong to distinct API installations. The
    // two widgets therefore cannot share a cache entry; attribution can.
    for (const asset of ["widget", "attribution"]) {
      const digest = response => {
        assert.equal(response.status, 200);
        assert.match(response.headers["content-type"], /javascript/);
        assert.ok(response.body.length > 0);
        return createHash("sha256").update(response.body).digest("hex");
      };
      const native = digest(await get("assets", `/${asset}.js`));
      const prefixed = digest(await get("partner", `/assets/${asset}.v1.js`));
      const direct = digest(await get("classic-assets", `/${asset}.v1.js`));
      assert.notEqual(prefixed, native);
      assert.notEqual(direct, native);
      assert.equal(direct === prefixed, asset === "attribution");
      for (const alias of [`${asset}.js`, `${asset}.latest.js`, `${asset}.classic.v1.js`, `scripts/${asset}.js`]) {
        assert.equal(digest(await get("partner", `/assets/${alias}`)), prefixed);
        assert.equal(digest(await get("classic-assets", `/${alias}`)), direct);
      }
      assert.equal((await get("partner", `/assets/direct/${asset}.js`)).status, 404);
      assert.equal((await get("classic-assets", `/assets/${asset}.js`)).status, 404);
      assert.equal((await get("assets", `/classic/${asset}.js`)).status, 404);
    }
    const page = await get("assets", "/app/widget");
    assert.equal(page.status, 200);
    assert.notEqual(page.headers["x-frame-options"], "DENY");
    await stand.trace();
  });
});
