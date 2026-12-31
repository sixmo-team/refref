// Local regression only, not a Docker network or operator attestation.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { hash } from "../apps/www/lib/io.mjs";
import { serve } from "../apps/www/scripts/serve.mjs";
import { isolated, run } from "../apps/www/scripts/test-utils.mjs";
import { gatewayHosts } from "./gateway-config.mjs";
import { denyOutside } from "./loopback.mjs";
import { database } from "./loopback-postgres.mjs";

const root = resolve(import.meta.dirname, "..");
const read = file => readFileSync(join(root, file), "utf8");
const address = "127.0.0.1";
const origin = name => `https://${name}.refref.test:4310`;
const siteName = "docs.".repeat(47) + "manual"; // 253 bytes with the .refref.test suffix.
const origins = Object.fromEntries(["auth", "app", "api", "refer", "partner", "core", "assets"].map(name => [name, origin(name)]));
const classic = { api: origin("classic-api"), refer: origin("classic-refer"), assets: origin("classic-assets") };

async function gateway(dir) {
  const prefix = process.env.REFREF_NGINX_ROOT ?? "/";
  const ca = join(dir, "tls.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=refref.test",
    "-addext", `subjectAltName=DNS:*.refref.test,DNS:${siteName}.refref.test`, "-keyout", join(dir, "tls.key"), "-out", ca], { stdio: "ignore" });
  const html = { auth: read("apps/auth/dist/index.html"), app: read("apps/webapp/dist/index.html") };
  writeFileSync(join(dir, "private-hosts.conf"), gatewayHosts({ origins: { ...origins, site: origin(siteName) }, classic }, html));
  // Substitute only the private mount paths and private DNS entries. Leave
  // the production routing, checks, rewrites and header policy intact.
  writeFileSync(join(dir, "billing.conf"), read("infra/nginx-billing.conf").replace("listen refref-gateway:", "listen 127.0.0.3:"));
  const config = read("infra/nginx.conf").replaceAll("/tmp/", dir + "/").replace("error_log /dev/stderr", "error_log stderr")
    .replace("/usr/lib/nginx/", join(prefix, "usr/lib/nginx/"))
    .replace("/etc/nginx/mime.types", join(prefix, "etc/nginx/mime.types"))
    .replace("/etc/nginx/private-hosts.conf", join(dir, "private-hosts.conf"))
    .replace("/etc/nginx/refref-billing/*.conf", join(dir, "billing.conf"))
    .replaceAll("/run/secrets/", dir + "/")
    .replace("refref-private-ingress:", "127.0.0.2:").replaceAll(/server (backend|assets):/g, `server ${address}:`);
  writeFileSync(join(dir, "nginx.conf"), config);
  const child = spawn(join(prefix, "usr/sbin/nginx"), ["-e", "stderr", "-p", dir, "-c", join(dir, "nginx.conf"), "-g", "daemon off;"], { stdio: "inherit" });
  const closed = once(child, "close");
  const trust = readFileSync(ca);
  const get = (name, path) => new Promise((accept, reject) => {
    const url = new URL(path, origin(name));
    httpsRequest({ host: address, port: 4310, path: url.pathname, servername: url.hostname, ca: trust, agent: false,
      headers: { host: url.host }, signal: AbortSignal.timeout(12_000) }, async res => {
      try {
        let body = "";
        for await (const chunk of res.setEncoding("utf8")) body += chunk;
        accept({ status: res.statusCode, headers: res.headers, body });
      } catch (error) { reject(error); }
    }).on("error", reject).end();
  });
  for (let i = 0; i < 80 && !existsSync(join(dir, "nginx.pid")) && child.exitCode === null; i++) await pause(25);
  assert.equal(child.exitCode, null, "gateway startup");
  return { get, async close() { child.kill("SIGTERM"); await closed; } };
}

async function provision(pg, partner, tsImport) {
  const { createWorkspaceProject } = await tsImport("../packages/coredb/test/tenant-world.ts", import.meta.url);
  const require = createRequire(join(root, "packages/coredb/package.json"));
  const { drizzle } = require("drizzle-orm/postgres-js");
  const { schema, partnerSchema: p } = await import("../packages/coredb/dist/index.js");
  return pg.provision(async client => {
    const db = drizzle(client, { schema });
    const { projectId, programId, landingPageUrl } = await createWorkspaceProject(client, "merchant", randomUUID());
    const participantId = "sender";
    await db.insert(schema.participant).values({ id: participantId, projectId, kind: "individual", externalId: "sender",
      provenance: { principal: "system:seed", operation: "gateway-probe" } });
    const code = { id: "issued", projectId, programId, participantId, code: "ingest42" };
    if (partner) {
      await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
      await db.insert(p.program).values({ id: programId, projectId, templateId: "single-sided", name: "Merchant",
        mode: "classic", status: "active", config: { brandConfig: { landingPageUrl } } });
      await db.insert(p.code).values(code);
    } else {
      await db.insert(schema.programEnrollment).values({ projectId, programId, participantId, startsAt: new Date("2024-01-01Z") });
      await db.insert(schema.referralCode).values(code);
    }
    return landingPageUrl;
  });
}

async function billingOnly() {
  const send = (path, method, headers = {}) => new Promise((accept, reject) => {
    httpRequest({ host: "127.0.0.3", port: 8080, path, method, agent: false, signal: AbortSignal.timeout(5000),
      headers: { host: "refref-gateway:8080", "content-type": "application/json", ...headers } }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; }).on("error", reject).on("end", () =>
        accept({ status: res.statusCode, headers: res.headers, body }));
    }).on("error", reject).end(method === "POST" ? "{}" : undefined);
  });
  for (const action of ["resolve", "reserve", "bind", "settle", "release", "adjust"]) {
    const path = `/tracking/v1/offer/${action}`;
    assert.equal((await send(path, "POST", { host: "foreign.test" })).status, 421);
    assert.equal((await send(path, "GET")).status, 405);
    assert.equal((await send(path, "POST")).status, 401);
    assert.equal((await send(path, "POST", { authorization: "Bearer invalid" })).status, 400);
    const response = await send(path, "POST", { "x-api-key": randomUUID(), origin: origins.app, "x-forwarded-host": "foreign.test" });
    assert.equal(response.status, 401);
    assert.equal(JSON.parse(response.body).message, "Invalid API key");
    assert.ok(!response.headers["set-cookie"] && !response.headers["access-control-allow-origin"]);
  }
  for (const path of ["/", "/health", "/api/auth/get-session", "/tracking/v1/track/signup", "/tracking/v1/track/purchase",
    "/tracking/v1/referrals/resolve", "/tracking/v1/offer/grant", "/tracking/v1/offer/resolve?x=1",
    "/tracking/v1/offer/bind/", "/tracking/v1/offer/%73ettle", "/tracking/v1/offer//reserve", "/tracking/v1/offer/other"])
    assert.equal((await send(path, "POST", { "x-api-key": randomUUID() })).status, 404, path);
  await assert.rejects(fetch("http://127.0.0.3:4310/"), error => error.cause?.code === "ECONNREFUSED");
}

async function readiness(get, ok) {
  const [core, api, refer, gateway] = await Promise.all([get("core", "/health"), get("api", "/health"), get("refer", "/health"), get("app", "/healthz")]);
  assert.deepEqual([core.status, api.status, refer.status, gateway.status], [ok ? 200 : 503, ok ? 200 : 503, 200, 200]);
  assert.deepEqual(JSON.parse(core.body), { ok, service: "refref-core" });
  assert.deepEqual(JSON.parse(api.body), { ok, service: "refref-api", checks: { api: { ok: true }, database: { ok } } });
  assert.equal(JSON.parse(refer.body).service, "refer");
  const [apiRoot, referRoot] = await Promise.all([get("api", "/"), get("refer", "/")]);
  assert.equal(apiRoot.status, api.status);
  assert.deepEqual(JSON.parse(apiRoot.body), JSON.parse(api.body));
  assert.equal(referRoot.status, 200);
  assert.equal(JSON.parse(referRoot.body).service, "refer");
  assert.equal(gateway.body, "ok");
}

// The two engines reserve a common code namespace. Never disable that guard
// to test the same historical code: each profile starts with an empty PGDATA.
for (const partner of [false, true]) test(`issued ingest42 on ${partner ? "B/F" : "U"}, billing boundary and PG outage`, { timeout: 125_000 }, async t => {
  await denyOutside();
  const { tsImport } = createRequire(join(root, "apps/core/package.json"))("tsx/esm/api");
  const { withRelay } = await tsImport("../apps/core/test/mail-relay.ts", import.meta.url);
  await withRelay("starttls", "accept", async relay => {
    const dir = mkdtempSync("/tmp/refref-gateway-");
    const clean = [];
    try {
      const pg = await database(dir);
      clean.push(pg.stop);
      const landing = await provision(pg, partner, tsImport);
      const mail = join(dir, "mail.json");
      writeFileSync(mail, JSON.stringify(relay.profile), { mode: 0o400 });
      process.env.BETTER_AUTH_SECRET = randomUUID();
      clean.push(() => { delete process.env.BETTER_AUTH_SECRET; });
      for (const [service, port] of [["api", 3001], ["refer", 3002], ["core", 3004]]) {
        const { parseEnv } = await import(`../apps/${service}/dist/env.js`);
        const { buildApp } = await import(`../apps/${service}/dist/app.js`);
        const env = parseEnv({ DATABASE_URL: pg.app, BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET, NODE_ENV: "test", HOST: address,
          LOG_LEVEL: "silent", CORE_URL: origins.core, APP_URL: origins.app, AUTH_APP_URL: origins.auth, TRUST_PROXY: "true",
          REFERRAL_HOST_URL: origins.refer, PARTNER_ORIGIN: origins.partner, CLASSIC_API_ORIGIN: classic.api,
          CLASSIC_REFER_ORIGIN: classic.refer, REFREF_MAIL_FILE: mail, REFERRAL_WORKER_ENABLED: "false" });
        const app = await buildApp({ env });
        clean.push(() => app.close());
        await app.listen({ host: address, port });
      }
      const { get, close } = await gateway(dir);
      clean.push(close);
      for (const name of partner ? ["classic-refer", "partner"] : ["refer"]) {
        const { status, headers } = await get(name, name === "partner" ? "/r/ingest42" : "/ingest42");
        assert.equal(status, 307);
        const destination = new URL(headers.location);
        assert.equal(destination.origin + destination.pathname, landing);
        if (partner) assert.equal(destination.search, "?refcode=ingest42");
        else assert.ok(destination.searchParams.get("refref_handoff"));
        assert.equal((await get(name, "/ingest")).status, 404);
        assert.equal((await get(name, name === "partner" ? "/r/ingest43" : "/ingest43")).status, 404);
      }
      if (!partner) {
        for (const [path, message] of [["/r/alice", "Project not found"], ["/AbC", "Referral code not found"]]) {
          const missing = await get("refer", path);
          assert.equal(missing.status, 404);
          const { error } = JSON.parse(missing.body);
          assert.equal(error.code, "NOT_FOUND");
          assert.equal(error.message, message);
        }
      }
      await pg.using(pg.app, async sql => {
        const [row] = await sql`SELECT count(*)::int AS total FROM public.touch`;
        assert.equal(row.total, partner ? 0 : 1);
      });
      if (partner) await t.test("apiProfiles: compare served YAML to every rendered endpoint, access rule and body", child => servedDocs(child, get));
      await billingOnly();
      assert.equal((await get(siteName, "/healthz")).status, 200);
      await readiness(get, true);
      pg.stop();
      try { await readiness(get, false); } finally { pg.start(); }
      await readiness(get, true);
    } finally {
      for (const close of clean.reverse()) await close();
      if (!existsSync(join(dir, "data/postmaster.pid"))) rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Build a temporary site from the bytes actually served at each authority.
// This is an unsigned local test input, not a release manifest. Use an
// independent YAML parser, not the site's projection, for expected operations.
async function servedDocs(t, get) {
  const require = createRequire(join(root, "apps/api/package.json"));
  const { parse } = require("yaml");
  const { chromium } = require("playwright");
  const site = isolated(t);
  const manifest = {}, expected = new Map();
  for (const [profile, host, file, prefix] of [
    ["native", "api", "openapi.yaml", ""], ["direct", "classic-api", "classic-openapi.yaml", ""],
    ["partner", "partner", "partner-openapi.yaml", "/tracking"],
  ]) {
    const { status, body } = await get(host, prefix + "/openapi");
    assert.equal(status, 200);
    assert.equal(hash(body), hash(read("apps/api/" + file)));
    const schema = parse(body);
    const operations = [];
    for (const [path, methods] of Object.entries(schema.paths)) {
      for (const [verb, operation] of Object.entries(methods)) {
        const auth = Object.keys(operation.security?.[0] ?? {})[0] ?? "public";
        const label = `${verb.toUpperCase()} ${path} ${auth}`;
        operations.push(label);
        expected.set(profile + ":" + label, { verb, operation, endpoint: `${verb.toUpperCase()} ${prefix}${path}` });
      }
    }
    manifest[profile] = { server: schema.servers[0].url, version: schema.info.version, operations: operations.sort(), sha256: hash(body) };
    writeFileSync(join(site, file), body);
  }
  const data = JSON.stringify(manifest);
  writeFileSync(join(site, "profiles.json"), data);
  const built = run(site, "build", { SITE_SPECS_DIR: site, SITE_PROFILES_SHA256: hash(data) }, "--docs");
  assert.equal(built.status, 0, built.stderr);
  const host = await serve(site, 0);
  t.after(() => { host.close(); host.closeAllConnections(); });
  const origin = `http://127.0.0.1:${host.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.REFREF_BROWSER });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block" });
  const outside = [];
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    outside.push(route.request().resourceType());
    return route.abort();
  });
  for (const [profile, { operations }] of Object.entries(manifest)) {
    const base = `${origin}/docs/api/${profile}`;
    assert.equal((await page.goto(base)).status(), 200);
    const links = await page.locator("a[data-operation]").evaluateAll(nodes => nodes.map(a => [a.dataset.operation, a.href]));
    assert.deepEqual(links.map(([name]) => name).sort(), operations);
    for (const [name, url] of links) {
      assert.ok(url.startsWith(base + "/"));
      assert.equal((await page.goto(url)).status(), 200);
      const { verb, operation, endpoint } = expected.get(profile + ":" + name);
      assert.equal(await page.locator("article p > code").first().textContent(), endpoint);
      const raw = await page.locator("article details pre code").textContent();
      const [block] = raw.split(/\n\n(?=\S)/);
      assert.deepEqual(parse(block)[verb], operation, profile + ":" + name);
    }
  }
  assert.deepEqual(outside, []);
}
