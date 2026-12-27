import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoDestination, demoOrigins } from "./demo-origins.mjs";
import { checkedBillingBridge } from "./billing-network.mjs";

test("an external billing bridge is not trusted by name alone", () => {
  const id = randomBytes(32).toString("hex");
  const member = randomBytes(32).toString("hex");
  const network = { Id: id, Name: `refref-billing-${randomUUID()}`, Driver: "bridge", Scope: "local",
    Internal: true, Ingress: false, EnableIPv6: false, ConfigOnly: false, Containers: { [member]: {} } };
  assert.equal(checkedBillingBridge(network, id, [member]), network.Name);
  for (const change of [{ Internal: false }, { Ingress: true }, { Id: member }, { Name: "bridge" },
      { Driver: "macvlan" }, { Containers: {} }, { Containers: { [id]: {}, [member]: {} } }, { EnableIPv6: true }])
    assert.throws(() => checkedBillingBridge({ ...network, ...change }, id, [member]), /Unapproved/);
});

function scope(t) {
  const dir = mkdtempSync(join(tmpdir(), "refref-offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = () => randomBytes(32).toString("hex");
  const env = {
    PATH: "/usr/bin:/bin", HOME: dir, DOCKER_CONFIG: dir, DOCKER_HOST: "unix://nonexistent",
    REFREF_INSTALLATION_ID: randomUUID(), REFREF_SECRET_DIR: dir,
    REFREF_DEMO_ID: randomUUID(), REFREF_DEMO_PASSWORD: fake(), REFREF_DEMO_ADMIN: fake(),
    REFREF_DEMO_DB: fake(), REFREF_DEMO_MIGRATOR: fake(), REFREF_DEMO_MAIL_FILE: join(dir, "demo.json"),
    REFREF_DEMO_AUTH_SECRET: fake(), REFREF_DEMO_API_KEY: fake(), REFREF_DEMO_CLIENT_SECRET: fake(),
    REFREF_MAIL_FILE: join(dir, "mail.json"), REFREF_OWNER_DIR: dir,
    ...Object.fromEntries(["POSTGRES", "BACKEND", "MIGRATE", "DEMO", "DEMO_WEB", "GATEWAY", "ASSETS"].map(name => [`REFREF_${name}_SHA256`, fake()])),
  };
  const config = (...files) => {
    const result = spawnSync("docker", ["compose", "--env-file", "/dev/null", "-p", "rr-config",
      "--profile", "*", ...files.flatMap(f => ["-f", f]), "config", "--format", "json"], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { env, config };
}

test("demo is separate, never builds or pulls, exposes loopback only and keeps all credentials explicit", t => {
  const { config, env } = scope(t);
  env.REFREF_SOURCE_APP_ORIGIN = "https://app.refref.test";
  env.REFREF_TEAM_MEMBER_LIMIT = "3";
  env.REFREF_PENDING_INVITE_LIMIT = "7";
  const { services, networks } = config("docker-compose.yml");
  assert.equal(networks.default.internal, true);
  for (const service of Object.values(services)) {
    assert.deepEqual(service.profiles, ["demo"]);
    assert.equal(service.pull_policy, "never");
    assert.match(service.image, /@sha256:[0-9a-f]{64}$/);
    assert.equal(service.build, undefined);
    for (const port of service.ports ?? []) assert.equal(port.host_ip, "127.0.0.1");
  }
  assert.equal(services.postgres.ports, undefined);
  assert.equal(services.postgres.environment.POSTGRES_DB, "refref_demo");
  assert.equal(services.core.environment.WEBHOOK_ALLOWED_ORIGINS, "http://acme:3003");
  assert.equal(services.api.environment.DISABLE_SIGN_UP, "false");
  for (const [name, service] of Object.entries(services)) {
    const server = ["demo-setup", "core", "api"].includes(name);
    assert.equal(service.environment?.REFREF_TEAM_MEMBER_LIMIT, server ? "3" : undefined);
    assert.equal(service.environment?.REFREF_PENDING_INVITE_LIMIT, server ? "7" : undefined);
  }
  assert.equal(services.acme.environment.REFREF_API_KEY, env.REFREF_DEMO_API_KEY);
  assert.equal(services.acme.environment.REFREF_SOURCE_APP_ORIGIN, env.REFREF_SOURCE_APP_ORIGIN);
  assert.ok(Object.entries(services).every(([name, value]) => name === "acme" || value.environment?.REFREF_SOURCE_APP_ORIGIN === undefined));
  assert.equal(services.core.environment.REFREF_MAIL_FILE, "/run/secrets/refref-mail.json");
  for (const name of ["api", "refer", "acme", "assets"]) assert.equal(services[name].environment.REFREF_MAIL_FILE, undefined);
  delete env.REFREF_DEMO_PASSWORD;
  assert.throws(() => config("docker-compose.yml"), /REFREF_DEMO_PASSWORD/);
});

test("only the gateway joins the optional billing network; default deployment has no billing listener config", t => {
  const { config, env } = scope(t);
  const files = ["compose.private.yml", "docker-compose.referrals.yml"];
  const isolated = config(files[0]);
  assert.equal(isolated.services.gateway.configs, undefined);
  assert.equal(isolated.networks["refref-billing"], undefined);
  assert.throws(() => config(...files), /REFREF_BILLING_NETWORK/);
  env.REFREF_BILLING_NETWORK = `billing-test-${randomUUID()}`;
  for (const overlays of [files, [...files, "docker-compose.mail.yml"]]) {
    const { services, networks } = config(...overlays);
    assert.equal(networks["refref-billing"].external, true);
    assert.equal(networks["refref-billing"].name, env.REFREF_BILLING_NETWORK);
    for (const [service, cfg] of Object.entries(services)) {
      if (service !== "gateway") assert.equal(cfg.networks?.["refref-billing"], undefined);
    }
    const { gateway } = services;
    assert.deepEqual(gateway.networks.services.aliases, ["refref-private-ingress"]);
    assert.deepEqual(gateway.networks["refref-billing"].aliases, ["refref-gateway"]);
    assert.deepEqual(gateway.ports.map(port => [port.host_ip, port.target]), [["127.0.0.1", 4310]]);
    assert.equal(gateway.configs[0].target, "/etc/nginx/refref-billing/routes.conf");
  }
});
test("authBuildParity: only a disposable Compose overlay can select the signup image profile", t => {
  const { config, env } = scope(t);
  env.DISABLE_SIGN_UP = "false";
  env.REFREF_SIGNUP_FIXTURE = "true";
  const runtime = (...extra) => config("compose.private.yml", ...extra).services.backend.environment;
  assert.equal(runtime().DISABLE_SIGN_UP, "true");
  assert.equal(runtime().REFREF_SIGNUP_FIXTURE, undefined);
  const signup = runtime("compose.signup.yml");
  assert.equal(signup.DISABLE_SIGN_UP, "false");
  assert.equal(signup.REFREF_SIGNUP_FIXTURE, "true");
});
test("private profile grants mail to the backend alone, bootstrap sees no mail or migrator secret", t => {
  const { config } = scope(t);
  const { services, networks } = config("compose.private.yml", "docker-compose.mail.yml");
  for (const service of Object.values(services)) {
    if (service === services.gateway) {
      assert.deepEqual(service.ports.map(({ host_ip, published, target }) => [host_ip, published, target]),
        [["127.0.0.1", "4310", 4310]]);
      assert.deepEqual(Object.keys(service.networks), ["services"]);
    } else assert.equal(service.ports, undefined);
    assert.equal(service.privileged, undefined);
    assert.equal(service.read_only, true);
  }
  for (const net of Object.values(networks)) assert.equal(net.internal, true);
  const secrets = name => services[name].secrets.map(secret => secret.source).sort();
  assert.deepEqual(secrets("backend"), ["refref_auth", "refref_mail", "refref_runtime"]);
  assert.deepEqual(secrets("bootstrap"), ["refref_auth", "refref_owner", "refref_runtime"]);
  assert.equal(services.backend.environment.DISABLE_SIGN_UP, "true");
  assert.equal(services.backend.environment.WEBHOOK_ALLOW_PRIVATE_TARGETS, "false");
  assert.equal(services.backend.environment.REFREF_MAIL_FILE, "/run/secrets/refref-mail.json");
  assert.equal(services.bootstrap.environment.REFREF_MAIL_FILE, undefined);
  assert.deepEqual(services.bootstrap.profiles, ["tools"]);
});

test("demo refuses cross-origin, credential-bearing and rebound navigation before network access", () => {
  for (const name of ["API", "CORE", "STORE", "REFER"]) {
    assert.throws(() => demoOrigins({ [`REFREF_${name}_URL`]: "https://external.invalid" }));
  }
  assert.throws(() => demoOrigins({ REFREF_STORE_URL: "http://127.0.0.1:3003" }));
  assert.throws(() => demoOrigins({ REFREF_REFER_URL: "http://127.0.0.1:3002" }));
  assert.equal(demoOrigins({ REFREF_API_URL: "http://127.0.0.1:3001" }).api, "http://127.0.0.1:3001");
  assert.equal(demoOrigins({ REFREF_CORE_URL: "http://127.0.0.1:3004" }).core, "http://127.0.0.1:3004");
  const urls = demoOrigins({});
  const issued = "http://localhost:3002/acme/valid?ref=q";
  assert.equal(demoDestination(issued, urls.refer).href, issued);
  for (const value of ["http://private@localhost:3002/acme", "http://localhost:3002.evil/acme",
    "https://cloud.invalid/link", "http://localhost:3003/signup", "//localhost:3002/path", "file:///x"])
    assert.throws(() => demoDestination(value, urls.refer));
  assert.throws(() => demoDestination(`${urls.store}/other?refref_handoff=canary`, urls.store, "/signup"));
});
