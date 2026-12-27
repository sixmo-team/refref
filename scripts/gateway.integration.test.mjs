import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { withIsolation } from "./isolation.mjs";
import { gatewayHosts } from "./gateway-config.mjs";

test("offline: classic hosts require opt-in and only Console trusts asset images", () => {
  const origins = Object.fromEntries(["api", "core", "refer", "app", "auth", "partner", "assets"]
    .map(name => [name, `https://${name}.fixture.test:4310`]));
  const classic = Object.fromEntries(["api", "refer", "assets"]
    .map(name => [name, `https://classic-${name}.fixture.test:4310`]));
  const html = { auth: "<script>auth()</script>", app: "<script>app()</script>" };
  for (const enabled of [false, true]) {
    const config = gatewayHosts({ origins, classic: enabled ? classic : null }, html);
    assert.match(config, /map \$host \$refref_partner_authority \{ default partner\.fixture\.test:4310; \}/);
    for (const origin of Object.values(classic))
      assert.equal(config.includes(`server_name ${new URL(origin).hostname};`), enabled);
    for (const name of ["app", "auth"]) {
      const block = config.split(`server_name ${name}.fixture.test;`)[1].split("server {")[0];
      assert.equal(block.match(/img-src ([^;]+)/)?.[1],
        `'self' data: blob:${name === "app" ? ` ${origins.assets}` : ""}`);
    }
  }
});

async function burst(count, probe) {
  let next = 0;
  const statuses = new Set();
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next++ < count) statuses.add(await probe());
  }));
  return statuses;
}

// The TLS trust store here is the installation's ephemeral CA, not the host's.
test("originsAndPrefixes: cold gateway and private services over real TLS", { timeout: 900_000 }, async () => {
  // Two cold starts: the 80-request SPA bursts must not share the same
  // 120-request static burst allowance, nor run after protected throttling.
  for (const classic of [false, true]) await withIsolation({
    project: `gateway-${randomUUID()}`, mail: "smtp", webhook: false, classic,
  }, async (stand) => {
    const ca = readFileSync(stand.caFile);
    function get(name, path, headers = {}, servername, payload) {
      const target = new URL(path, stand.origins[name]);
      assert.equal(target.origin, stand.origins[name]);
      return new Promise((resolve, reject) => {
        const req = request(target, { ca, agent: false, headers, method: payload ? "POST" : "GET", servername: servername ?? target.hostname,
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
        req.end(payload);
      });
    }
    function json(response) {
      assert.match(response.headers["content-type"], /^application\/json(?:;|$)/i);
      return JSON.parse(response.body);
    }
    const canary = `mail-${randomUUID()}`;
    const verification = `/verify-email?token=${canary}`;
    const pageLink = await get("auth", verification);
    assert.equal(pageLink.status, 200);
    assert.equal(pageLink.headers["referrer-policy"], "no-referrer");
    const refusal = await get("core", `/api/auth${verification}`, { Cookie: `refref.session_token=${canary}` });
    assert.ok([302, 400, 401, 403].includes(refusal.status));
    for (const response of [pageLink, refusal])
      assert.ok(!JSON.stringify(response).includes(canary), "Sensitive verification input reflected by the gateway");
    if (!classic) {
      // Connect to the admitted listener even when disabled names have no DNS.
      for (const name of ["api", "refer", "assets"]) {
        assert.equal(Object.hasOwn(stand.origins, `classic-${name}`), false);
        const sni = `classic-${new URL(stand.origins[name]).hostname}`;
        await assert.rejects(get(name, "/", { Host: `${sni}:4310` }, sni), /unrecognized name|alert number 112/i);
      }
    }
    for (const app of classic ? ["auth", "app"] : ["app"]) {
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
      if (!classic || app === "auth") {
        assert.deepEqual(await burst(80, async () => {
          const response = await get(app, chunk);
          assert.match(response.headers["content-type"], /javascript/);
          assert.ok(response.body.length > 0);
          return response.status;
        }), new Set([200]));
      }
      if (!classic) {
        assert.deepEqual(await burst(12, async () => {
          const widget = await get("partner", "/assets/widget.v1.js");
          assert.match(widget.headers["content-type"], /javascript/);
          assert.ok(widget.body.length > 0);
          return widget.status;
        }), new Set([200]));
        async function session() {
          const response = await get("core", "/api/auth/get-session");
          if (response.status === 200) assert.equal(json(response), null);
          return response.status;
        }
        assert.equal(await session(), 200);
        assert.deepEqual(await burst(80, session), new Set([200, 429]));
        await stand.trace();
        return;
      }
      for (const path of ["/api/unknown", "/ingest", "/ingest/v1", "/ingest/static/x.js", "/v1/nothing", "/api/configure", "/api/reset"])
        assert.equal((await get(app, path)).status, 404);
    }
    for (const [name, prefix, service] of [
      ["api", "", "refref-api"], ["classic-api", "", "refref-api"], ["partner", "/tracking", "refref-api"],
      ["refer", "", "refer"], ["classic-refer", "", "refer"], ["partner", "/r", "refer"],
      ["core", "", "refref-core"],
    ]) {
      for (const path of service === "refref-core" ? ["/health"] : ["/", "/health"]) {
        const start = performance.now();
        const response = await get(name, prefix + path);
        assert.ok(performance.now() - start < 1000, `${name}${prefix}${path} took >= 1s`);
        assert.equal(response.status, 200);
        const body = json(response);
        assert.equal(body.service, service);
        if (service === "refer") {
          assert.equal(body.status, "ok");
          if (!prefix && path === "/") assert.equal(body.message, "RefRef Refer Server");
          if (!prefix && path === "/health") assert.ok(Number.isFinite(Date.parse(body.timestamp)));
        } else {
          assert.equal(body.ok, true);
          if (service === "refref-api") assert.deepEqual(body.checks, { api: { ok: true }, database: { ok: true } });
        }
      }
    }
    const live = await get("app", "/healthz");
    assert.equal(live.status, 200);
    assert.equal(live.body, "ok");
    for (const name of ["refer", "classic-refer", "partner"]) {
      for (const path of ["/ingest", "/ingest/v1"]) {
        const denied = await get(name, path);
        assert.equal(denied.status, 404);
        assert.doesNotMatch(denied.headers["content-type"], /json/);
      }
      // On an empty stand, a routable but unissued code must reach Refer,
      // not the gateway's reserved-prefix denial or a generic router 404.
      const lookup = await get(name, name === "partner" ? "/r/ingest42" : "/ingest42");
      assert.equal(lookup.status, 404);
      const { error } = json(lookup);
      assert.equal(error.code, "NOT_FOUND");
      assert.equal(error.message, name === "refer" ? "Referral code not found" : "Referral link not found");
    }
    assert.equal((await get("app", "/", { Host: new URL(stand.origins.auth).host })).status, 421);
    assert.equal((await get("api", "/openapi")).status, 200);
    const prefixed = await get("partner", "/tracking/openapi");
    const direct = await get("classic-api", "/openapi");
    assert.equal(prefixed.status, 200);
    assert.equal(direct.status, 200);
    assert.match(prefixed.body, /\/landing-context/);
    assert.match(prefixed.body, /\/offer\/reserve/);
    assert.match(direct.body, /\/track\/purchase/);
    assert.doesNotMatch(direct.body, /\/offer\/|\/landing-context|\/referrals\/resolve/);
    assert.equal((await get("api", "/tracking/v1/track/purchase")).status, 404);
    const oversized = Buffer.alloc(256 * 1024 + 1, 0x61);
    const rejected = await get("partner", "/tracking/v1/track/signup",
      { "content-type": "application/json", "content-length": oversized.length }, undefined, oversized);
    assert.equal(rejected.status, 413);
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
