import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { initEnvironment, privateCredentials } from "./dev.mjs";
import { buildOptions, verifiedSet, composeOptions, checkBillingDeployment, safeLog, statusRows, stageMail, stageSecrets } from "./private-stack.mjs";

const digest = () => randomBytes(32).toString("hex");
const installation = randomUUID();
const report = Buffer.from(JSON.stringify({ images: { postgres: digest(), node: digest(), nginx: digest() } }));
const images = { backend: digest(), migrate: digest(), assets: digest(), gateway: digest() };
const permit = { installation, report: createHash("sha256").update(report).digest("hex"), images,
  provenance: true, sbom: true, reviewed: true };
const approved = () => verifiedSet(report, installation, permit);
const mailDestination = { transport: "smtp", host: "relay.example.test", address: "10.0.0.8", port: 2525, tls: "starttls" };
const mailSettings = { REFREF_MAIL_TRANSPORT: "smtp", REFREF_SMTP_HOST: "relay.example.test", REFREF_SMTP_PORT: "2525",
  REFREF_SMTP_TLS: "starttls", REFREF_SMTP_FROM: "sender@example.test", REFREF_SMTP_USER: "sender", REFREF_SMTP_PASSWORD: "test-only" };

function temporary(t) {
  const dir = mkdtempSync("/tmp/refref-operator-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("operatorCli: do not activate a stale, incomplete or overridden private image set", () => {
  assert.equal(approved().postgres, JSON.parse(report).images.postgres);
  for (const patch of [{ installation: randomUUID() }, { report: digest() }, { sbom: false }, { provenance: false },
    { reviewed: false }, { images: { ...images, gateway: undefined } }, { images: { ...images, postgres: digest() } },
    { images: { ...images, migrate: "latest" } }, { images: { ...images, backend: images.gateway } }])
    assert.throws(() => verifiedSet(report, installation, { ...permit, ...patch }));
  assert.throws(() => verifiedSet(Buffer.concat([report, Buffer.from(" ")]), installation, permit));
});

test("sourceOffer: no unreviewed archive, mixed commit or shared origin in the gateway", t => {
  const dir = temporary(t), commit = "a".repeat(40);
  const offer = { path: `/source/refref-${commit}.tar`, sha256: digest(), rightsReviewed: true, commit };
  const options = (source, site) => composeOptions(dir, installation, approved(), { site }, { source, commit, mailDestination });
  for (const change of [{ rightsReviewed: false }, { path: "/source/latest.tar" }, { sha256: "" }, { commit: "b".repeat(40) }])
    assert.throws(() => options({ ...offer, ...change }));
  assert.throws(() => options(offer, "https://app.refref.test:4310"));
  assert.ok(!options(undefined).prefix.includes("compose.source.yml"));
});
test("operatorCli: only the reviewed project and immutable targets reach actual Compose config", t => {
  const dir = temporary(t);
  const pins = approved();
  const commit = "b".repeat(40);
  const source = { commit, path: `/source/refref-${commit}.tar`, sha256: digest(), rightsReviewed: true };
  const { env, prefix } = composeOptions(dir, installation, pins, { site: "https://help.internal.test:4310" },
    { commit, source, mailDestination, workerEnabled: false, cookieSameSite: "none", teamMemberLimit: 3, pendingInviteLimit: 7 });
  assert.ok(env.DOCKER_HOST.endsWith(`/${installation}/engine.sock`));
  env.DOCKER_HOST = "unix://nonexistent";
  const services = JSON.parse(execFileSync("/usr/bin/docker", [...prefix, "config", "--format", "json"], {env}));
  assert.equal(services.name, `private-${installation}`);
  assert.equal(services.services.backend.environment.DOCS_ORIGIN, "https://help.internal.test:4310");
  assert.equal(services.services.backend.environment.REFERRAL_WORKER_ENABLED, "false");
  assert.equal(services.services.backend.environment.AUTH_COOKIE_SAME_SITE, "none");
  assert.equal(services.services.backend.environment.REFREF_SOURCE_OFFER, "true");
  assert.equal(services.services.bootstrap.environment.REFREF_SOURCE_OFFER, "true");
  for (const service of ["backend", "bootstrap"]) {
    assert.equal(services.services[service].environment.REFREF_TEAM_MEMBER_LIMIT, "3");
    assert.equal(services.services[service].environment.REFREF_PENDING_INVITE_LIMIT, "7");
  }
  assert.equal(services.secrets.refref_mail.file, join(dir, "mounts/runtime/refref-mail.json"));
  for (const [service, config] of Object.entries(services.services)) {
    if (service !== "gateway") assert.ok(!config.volumes?.some(v => v.target.startsWith("/srv/source")));
    assert.equal(config.environment?.REFREF_MAIL_FILE, service === "backend" ? "/run/secrets/refref-mail.json" : undefined);
    assert.equal(!!config.secrets?.some(secret => secret.source === "refref_mail"), service === "backend");
  }
  const offers = services.services.gateway.volumes;
  assert.deepEqual(offers.map(v => v.target).sort(), ["/srv/source/index.html", `/srv/source/refref-${commit}.tar`]);
  assert.ok(offers.every(v => v.type === "bind" && v.read_only === true && !v.bind?.create_host_path));
  for (const [service, key] of Object.entries({ database: "postgres", migrate: "migrate", backend: "backend",
    assets: "assets", gateway: "gateway", bootstrap: "backend" })) {
    assert.equal(services.services[service].image.split("@sha256:")[1], pins[key]);
    assert.equal(services.services[service].pull_policy, "never");
  }
  assert.deepEqual(services.services.gateway.ports.map(({host_ip, target}) => [host_ip, target]), [["127.0.0.1", 4310]]);
  assert.equal(services.services.bootstrap.volumes[0].source, join(dir, "owner"));
  assert.equal(services.secrets.refref_owner.file, join(dir, "mounts/runtime/refref_owner"));
  assert.throws(() => composeOptions(dir, "shared-prod", pins, undefined, { mailDestination }));
});

test("operatorCli: private membership and pending invite caps are independently bounded", t => {
  const dir = temporary(t);
  const env = limits => composeOptions(dir, installation, approved(), undefined, { mailDestination, ...limits }).env;
  assert.equal(env({ pendingInviteLimit: 7 }).REFREF_TEAM_MEMBER_LIMIT, "100");
  assert.equal(env({ teamMemberLimit: 3 }).REFREF_PENDING_INVITE_LIMIT, "100");
  for (const field of ["teamMemberLimit", "pendingInviteLimit"]) {
    for (const value of ["3", 0, -1, 0.1, null, true, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(() => env({ [field]: value }));
  }
});

test("operatorCli: only a manifest-bound private network selects HTTPS recipients and the checked gateway overlay", t => {
  const dir = temporary(t);
  const h = digest(), gateway = digest(), id = digest();
  const billingBridge = { id, members: [h] };
  const webhookDestinations = [{ origin: "https://hooks.example.test", address: "192.0.2.6" },
    { origin: "https://other.example.test:8443", address: "192.0.2.7" }];
  const network = { actor: "ops-1", billingBridge, webhookDestinations };
  const release = { ...permit, lease: randomUUID(), mailDestination, network };
  const bytes = value => Buffer.from(JSON.stringify(value));
  const options = (patch, manifest = bytes({ ...release, ...patch })) =>
    composeOptions(dir, installation, approved(), undefined, { ...release, ...patch }, manifest);
  const off = options({ network: undefined, billingBridge, webhookDestinations, WEBHOOK_ALLOWED_ORIGINS: "https://api.refref.app" });
  checkBillingDeployment(off, () => assert.fail("no engine discovery"), false);
  assert.ok(!off.prefix.includes("docker-compose.referrals.yml"));
  assert.equal(off.env.REFREF_BILLING_NETWORK, undefined);
  assert.ok(!off.env.WEBHOOK_ALLOWED_ORIGINS);
  for (const change of [{ installation: randomUUID() }, { lease: "" }, { network: null },
    { network: { ...network, manifestSha256: digest() } }, { network: { ...network, actor: "" } },
    { network: { ...network, billingBridge: { ...billingBridge, members: [h, h] } } },
    { network: { ...network, billingBridge: { ...billingBridge, name: "bridge" } } }])
    assert.throws(() => options(change));
  assert.throws(() => options({}, Buffer.alloc(0)));
  assert.throws(() => options({ lease: randomUUID() }, bytes(release)));
  assert.throws(() => options({ network: { ...network, actor: "other" } }, bytes(release)));
  const config = options();
  const name = `refref-billing-${randomUUID()}`;
  const bridge = { Id: id, Name: name, Driver: "bridge", Scope: "local", Internal: true, Ingress: false,
    EnableIPv6: false, ConfigOnly: false, Containers: { [h]: {} } };
  const read = (...args) => {
    if (args[0] === "compose") {
      assert.ok(args.includes(`private-${installation}`) && args.includes("ps") && args.at(-1) === "gateway");
      return gateway + "\n";
    }
    assert.deepEqual(args.slice(0, 2), ["network", "inspect"]);
    assert.ok([id, name].includes(args[2]));
    return JSON.stringify([bridge]);
  };
  assert.equal(config.network.manifestSha256, createHash("sha256").update(bytes(release)).digest("hex"));
  assert.equal(config.env.REFREF_BILLING_NETWORK, undefined);
  checkBillingDeployment(config, read, false);
  assert.equal(config.env.REFREF_BILLING_NETWORK, name);
  assert.throws(() => checkBillingDeployment(config, read, true));
  bridge.Containers[gateway] = {};
  assert.throws(() => checkBillingDeployment(config, read, false));
  checkBillingDeployment(config, read, true);
  const plan = JSON.parse(execFileSync("/usr/bin/docker", [...config.prefix, "config", "--format", "json"],
    { env: { ...config.env, DOCKER_HOST: "unix://nonexistent" } }));
  assert.equal(plan.networks["refref-billing"].name, name);
  assert.deepEqual(plan.services.gateway.networks["refref-billing"].aliases, ["refref-gateway"]);
  assert.equal(plan.services.backend.environment.WEBHOOK_ALLOWED_ORIGINS, "https://hooks.example.test,https://other.example.test:8443");
  assert.equal(plan.services.backend.environment.WEBHOOK_ALLOW_PRIVATE_TARGETS, "false");
  assert.ok(!plan.services.bootstrap.environment.WEBHOOK_ALLOWED_ORIGINS);
  const rogue = digest();
  bridge.Containers[rogue] = {};
  assert.throws(() => checkBillingDeployment(config, read, true));
  delete bridge.Containers[rogue];
  bridge.Id = digest();
  assert.throws(() => checkBillingDeployment(config, read, true));
});

test("operatorCli: operator-only secrets stay out of public build arguments and disabled sinks receive no mount", t => {
  const dir = temporary(t);
  const { env, prefix } = composeOptions(dir, installation, approved(), undefined, {
    mailDestination, diagnostics: true, consoleInvite: { projectId: "operator", programId: "operator-program" }, payoutNamespace: "merchant-1",
  });
  assert.ok(prefix.includes("compose.diagnostics.yml"));
  assert.equal(env.REFREF_DIAGNOSTICS_DIR, join(dir, "diagnostics"));
  assert.equal(env.CONSOLE_INVITE_PROGRAM_ID, "operator-program");
  assert.equal(env.PAYOUT_MANUAL_EXECUTION_NAMESPACE, "merchant-1");
  assert.ok(!composeOptions(dir, installation, approved(), undefined, { mailDestination }).prefix.includes("compose.diagnostics.yml"));
  for (const change of [{ diagnostics: "true" }, { consoleInvite: { projectId: "only" } }, { payoutNamespace: "a\nb" },
    { cookieSameSite: "bad" }, { profile: "signup" }])
    assert.throws(() => composeOptions(dir, installation, approved(), undefined, { mailDestination, ...change }));
});

test("operatorCli: maintenance pause reaches Compose and mail needs one approved nonsecret route", t => {
  const dir = temporary(t);
  const options = release => composeOptions(dir, installation, approved(), undefined, release);
  assert.equal(options({ mailDestination, workerEnabled: false }).env.REFERRAL_WORKER_ENABLED, "false");
  assert.equal(options({ mailDestination }).env.REFERRAL_WORKER_ENABLED, "true");
  for (const workerEnabled of ["false", 0, null]) assert.throws(() => options({ mailDestination, workerEnabled }));
  for (const route of [undefined, null, "off", { transport: "capture" }, { ...mailDestination, tls: "plain" },
    { ...mailDestination, settings: mailSettings }, { ...mailDestination, address: "169.254.169.254" }])
    assert.throws(() => options({ mailDestination: route }));
});

test("operatorCli: only the installation's matching private descriptor reaches the Core mount", t => {
  const dir = temporary(t);
  const file = join(dir, `refref-mail-${installation}.json`);
  const options = composeOptions(dir, installation, approved(), undefined, { mailDestination });
  assert.ok(options.prefix.includes("docker-compose.mail.yml"));
  assert.equal(options.env.REFREF_MAIL_FILE, join(dir, "mounts/runtime/refref-mail.json"));
  assert.doesNotMatch(JSON.stringify(options), /test-only|sender@example|REFREF_SMTP/);
  const profile = JSON.stringify({ destination: mailDestination, settings: mailSettings });
  writeFileSync(file, profile, { mode: 0o600 });
  const stage = (route = mailDestination, active = false) => stageMail(dir, installation, route, active);
  assert.throws(() => stageMail(dir, randomUUID(), mailDestination, false));
  for (const change of [{ host: "other.example.test" }, { address: "10.0.0.9" }, { port: 465 }, { tls: "implicit" }])
    assert.throws(() => stage({ ...mailDestination, ...change }));
  chmodSync(file, 0o644);
  assert.throws(() => stage());
  chmodSync(file, 0o400);
  const identity = stage();
  assert.equal(readFileSync(options.env.REFREF_MAIL_FILE, "utf8"), profile);
  assert.equal(statSync(options.env.REFREF_MAIL_FILE).mode & 0o777, 0o400);
  assert.equal(stage(mailDestination, true), identity);
  assert.throws(() => stage());
  rmSync(file);
  writeFileSync(file, profile.replace("test-only", "rotated"), { mode: 0o600 });
  assert.throws(() => stage(mailDestination, true));
  writeFileSync(file, JSON.stringify({ destination: mailDestination, settings: { ...mailSettings, REFREF_RESEND_API_KEY: "test-only" } }));
  assert.throws(() => stage(), /unauthorized mail/i);
  rmSync(file);
  symlinkSync(options.env.REFREF_MAIL_FILE, file);
  assert.throws(() => stage(mailDestination, true));
});

test("operatorCli: no raw request, env, host or secret ever reaches status or logs", () => {
  const project = `private-${installation}`;
  const row = { Project: project, Service: "database", Name: "private-user-token", State: "running",
    Health: "healthy", Command: "private-user-token", Labels: "secret" };
  assert.deepEqual(statusRows(JSON.stringify(row), project), [{ service: "database", state: "running", health: "healthy" }]);
  for (const change of [{ Project: "another" }, { Service: "token" }, { Health: "user@example.test" }])
    assert.throws(() => statusRows(JSON.stringify({ ...row, ...change }), project));
  const logs = ["2026-01-02T03:04:05.321Z database refused: password=leak", ...Array.from({ length: 101 }, (_, i) =>
    `2026-01-02T03:04:05.321Z ${JSON.stringify({ level: 50, msg: "leak", err: { type: "secret" }, req: { method: "POST", url: "?token=leak" }, res: { statusCode: i === 100 ? 403 : 202 } })}`)];
  const visible = safeLog(logs.join("\n"));
  assert.equal(visible.length, 100);
  assert.deepEqual(visible.at(-1), { at: "2026-01-02T03:04:05.321Z", level: 50, method: "POST", status: 403 });
  assert.doesNotMatch(JSON.stringify(visible), /secret|token|leak/);
  assert.deepEqual(safeLog("unstructured secret\n2026-01-02T03:04:05.321Z null"), [{at:"2026-01-02T03:04:05.321Z"}]);
});

test("operatorCli: isolated private files are readable only by the consuming identity or its mount", t => {
  const dir = temporary(t);
  initEnvironment(dir);
  const { runtime, database } = stageSecrets(dir, privateCredentials(dir));
  assert.equal(statSync(runtime).mode & 0o777, 0o700);
  for (const [path, name, mode] of [[runtime, "refref_app", 0o400], [runtime, "refref_auth", 0o400],
    [runtime, "refref_owner", 0o400], [database, "refref_migrator", 0o444], [database, "refref_admin", 0o444]]) {
    assert.equal(statSync(join(path, name)).mode & 0o777, mode);
    const original = join(dir, name === "refref_owner" ? "credentials.txt" : name);
    assert.equal(statSync(original).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(join(path, name)), readFileSync(original));
  }
  rmSync(join(runtime, "refref_owner"));
  symlinkSync(join(dir, "credentials.txt"), join(runtime, "refref_owner"));
  assert.throws(() => stageSecrets(dir, privateCredentials(dir)));
  assert.equal(statSync(join(dir,"credentials.txt")).mode & 0o777, 0o600);
  const other = temporary(t);
  initEnvironment(other);
  writeFileSync(join(other, "refref_migrator"), "bad");
  assert.throws(() => stageSecrets(other, privateCredentials(other)));
});

test("operatorCli: only an isolated bounded builder may write a candidate, never the active selection", () => {
  const builder = { report: permit.report, installation, builder: digest(), verifier: digest(),
    memory: 2 ** 31, swap: 0, cpus: 1, pids: 384, parallelism: 1, logBytes: 10 << 20,
    logFiles: 3, privileged: false, exclusive: true, freeBytes: 8 * 1024 ** 3 };
  const args = buildOptions(builder, installation, report, "gateway", "/tmp/operator");
  const source = join(import.meta.dirname, "..");
  const canary = digest();
  for (const target of ["migrate", "backend", "assets", "gateway"]) {
    const command = buildOptions({ ...builder, BETTER_AUTH_SECRET: canary, DATABASE_URL: canary },
      installation, report, target, "/tmp/operator");
    const inputs = command.flatMap((arg, index) => arg === "--local" ? [command[index + 1]] : []);
    assert.deepEqual(inputs.sort(), ["admission=/admission", `context=${source}`, `dockerfile=${source}`]);
    assert.ok(!command.some(arg => arg.includes(canary) || /^--(?:secret|ssh|import-cache|export-cache)(?:=|$)/.test(arg)));
  }
  assert.ok(args.includes("force-network-mode=none"));
  assert.ok(args.includes("build-arg:VITE_DISABLE_SIGN_UP=true"));
  assert.ok(args.includes("build-arg:VITE_REFREF_SOURCE_OFFER=false"));
  const signup = { ...builder, profile: "signup", sourceOffer: true };
  assert.throws(() => buildOptions(signup, installation, report, "gateway", "/tmp/operator"));
  const isolated = buildOptions({ ...signup, disposable: true }, installation, report, "gateway", "/tmp/operator");
  for (const arg of ["VITE_DISABLE_SIGN_UP=false", "VITE_REFREF_SIGNUP_FIXTURE=true", "VITE_REFREF_SOURCE_OFFER=true"])
    assert.ok(isolated.includes(`build-arg:${arg}`));
  const featureBuild = buildOptions({ ...builder, diagnostics: true, consoleInvite: true, payoutNamespace: "server-only" },
    installation, report, "gateway", "/tmp/operator");
  assert.ok(featureBuild.includes("build-arg:VITE_REFREF_LOCAL_DIAGNOSTICS=true"));
  assert.ok(featureBuild.includes("build-arg:VITE_CONSOLE_INVITE_ENABLED=true"));
  assert.ok(!featureBuild.some(arg => arg.includes("server-only")));
  const community = communityURL => buildOptions({ ...builder, communityURL }, installation, report, "gateway", "/tmp/operator");
  assert.ok(!args.some(arg => arg.startsWith("build-arg:VITE_COMMUNITY_URL=")));
  const address = "https://community.example.test/groups/referrals";
  assert.ok(community(address).includes(`build-arg:VITE_COMMUNITY_URL=${address}`));
  for (const invalid of ["http://community.example.test", "https://operator@community.example.test",
    `${address}?token=private`, `${address}#fragment`, `${address}/../other`, "https://community.example.test:0"])
    assert.throws(() => community(invalid));
  assert.ok(args.includes("attest:provenance=mode=max"));
  assert.ok(args.includes(`build-arg:VERIFIER_SHA256=${builder.verifier}`));
  assert.ok(args.includes("type=oci,dest=/tmp/operator/gateway.oci.tar"));
  for (const change of [{ report: digest() }, { cpus: 2 }, { pids: 0 }, { memory: 1 }, { privileged: true },
    { parallelism: 0 }, { freeBytes: builder.freeBytes - 1 }, { logFiles: 0 }, { exclusive: false }])
    assert.throws(() => buildOptions({ ...builder, ...change }, installation, report, "gateway", "/tmp/operator"));
  assert.throws(() => buildOptions(builder, installation, report, "workspace", "/tmp/operator"));
});

test("operatorCli: duplicate credentials fail before any private secret is mounted", t => {
  const dir = temporary(t);
  initEnvironment(dir);
  const admin = readFileSync(join(dir, "refref_admin"));
  writeFileSync(join(dir, "refref_app"), admin);
  assert.throws(() => stageSecrets(dir, privateCredentials(dir)), /Shared credentials/);
  assert.throws(() => statSync(join(dir, "mounts")), { code: "ENOENT" });
});
