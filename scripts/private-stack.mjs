import { privateDirectory, secret } from "./dev.mjs";
import { createHash, X509Certificate, createPrivateKey, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseMailDestination, readMailDescriptor } from "../apps/core/src/mail.ts";
import { privateProfile } from "../apps/core/scripts/public-profile.mjs";
import { privateFence, privateScope } from "./isolation.mjs";
import { checkedBillingBridge } from "./billing-network.mjs";

const targets = ["migrate", "backend", "assets", "gateway"];
const originNames = ["app", "auth", "core", "api", "refer", "assets", "partner"];
const base = "/run/refref-private";
const source = resolve(import.meta.dirname, "..");
const docker = "/usr/bin/docker";
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = data => createHash("sha256").update(data).digest("hex");
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function requirePrivate(ok) {
  if (!ok) throw new Error("Private worker or installation mismatch");
}
function trusted(path, kind = "isFile") {
  const stat = lstatSync(path);
  requirePrivate(stat[kind]() && stat.uid === 0 && !(stat.mode & (kind === "isSocket" ? 0o002 : 0o022)) &&
    realpathSync(path) === path);
  return path;
}
const approved = path => JSON.parse(readFileSync(trusted(path), "utf8"));
function original(path, maximum = 512) {
  return secret(path, /^[^\0]+$/, maximum);
}
// File-backed Compose secrets keep the host uid and mode. Never loosen the
// originals, or bind an installation directory (including its siblings).
export function stageSecrets(dir) {
  const database = privateDirectory(join(dir, "mounts"));
  const runtime = privateDirectory(join(database, "runtime"));
  privateDirectory(join(dir, "owner"));
  function stage(path, bytes, mode) {
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    chmodSync(path, mode);
  }
  for (const role of ["refref_admin", "refref_migrator", "refref_app", "refref_auth", "refref_owner"]) {
    const bytes = original(join(dir, role === "refref_owner" ? "credentials.txt" : role));
    requirePrivate((role === "refref_owner" ? /^EMAIL=dev-[a-f0-9-]{36}@refref\.invalid\nPASSWORD=[a-f0-9]{64}\n$/
      : /^[a-f0-9]{64}\n$/).test(bytes));
    if (role !== "refref_auth" && role !== "refref_owner") stage(join(database, role), bytes, 0o444);
    if (role !== "refref_admin" && role !== "refref_migrator") stage(join(runtime, role), bytes, 0o400);
  }
  return { database, runtime };
}

const mailMount = dir => join(dir, "mounts/runtime/refref-mail.json");

export function stageMail(dir, installation, approvedDestination, active) {
  requirePrivate(id.test(installation));
  const file = join(dir, `refref-mail-${installation}.json`);
  const { bytes, destination } = readMailDescriptor(file, true);
  requirePrivate(isDeepStrictEqual(destination, approvedDestination));
  const mount = mailMount(dir);
  if (active) {
    requirePrivate(readMailDescriptor(mount).bytes.equals(bytes));
  } else {
    privateDirectory(join(dir, "mounts"));
    privateDirectory(join(dir, "mounts/runtime"));
    writeFileSync(mount, bytes, { flag: "wx", mode: 0o400 });
  }
  return hash(bytes);
}

function stageTLS(dir, hosts) {
  const cert = original(join(dir, "tls.crt"), 65536), key = original(join(dir, "tls.key"), 16384);
  const leaf = new X509Certificate(cert);
  requirePrivate(leaf.checkPrivateKey(createPrivateKey(key)) && Date.parse(leaf.validFrom) <= Date.now() &&
    Date.parse(leaf.validTo) > Date.now() && hosts.every(url => leaf.checkHost(new URL(url).hostname)));
  const tls = privateDirectory(join(dir, "mounts/gateway"));
  for (const [name, bytes] of [["tls.key", key], ["tls.crt", cert]]) {
    const path = join(tls, name);
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    chmodSync(path, 0o444); // nginx uid 101; only this file, under two 0700 directories.
  }
}

function profile(input = {}) {
  const origins = Object.fromEntries(originNames.map(name => [name, input[name] ?? `https://${name}.refref.test:4310`]));
  requirePrivate(Object.keys(input).every(key => originNames.includes(key) || key === "classic" || key === "site"));
  if (input.site !== undefined) {
    requirePrivate(typeof input.site === "string" && !!input.site);
    origins.site = input.site;
  }
  const { classic } = privateProfile({ CORE_URL: origins.core, API_URL: origins.api, ASSETS_URL: origins.assets,
    DOCS_ORIGIN: origins.site,
    APP_URL: origins.app, AUTH_APP_URL: origins.auth, PARTNER_ORIGIN: origins.partner, REFERRAL_HOST_URL: origins.refer,
    TRUSTED_ORIGINS: `${origins.app},${origins.auth}`, DISABLE_SIGN_UP: "true", ENABLE_PASSWORD_AUTH: "true",
    ENABLED_SOCIAL_AUTH: "", ENABLE_MAGIC_LINK_AUTH: "false", CLASSIC_API_ORIGIN: input.classic?.api,
    CLASSIC_REFER_ORIGIN: input.classic?.refer, CLASSIC_ASSETS_ORIGIN: input.classic?.assets });
  requirePrivate(!input.classic || classic);
  return Object.fromEntries([...Object.entries(origins).map(([k,v]) => [`REFREF_${k.toUpperCase()}_ORIGIN`,v]),
    ...Object.entries(classic ?? {}).map(([k,v]) => [`CLASSIC_${k.toUpperCase()}_ORIGIN`,v])]);
}

// Preloaded base images are bound to the signed supply report. The output
// manifests require a separate root-owned decision, never the build's own ID.
export function verifiedSet(bytes, installation, release) {
  const { images } = release;
  const postgres = JSON.parse(bytes).images.postgres;
  requirePrivate(id.test(installation) && release.installation === installation && release.report === hash(bytes) &&
    release.provenance === true && release.sbom === true && release.reviewed === true && digest(postgres) &&
    images && Object.keys(images).length === targets.length && targets.every(key => digest(images[key])) &&
    new Set([postgres, ...Object.values(images)]).size === targets.length + 1);
  return { postgres, ...Object.fromEntries(targets.map(name => [name, images[name]])) };
}

export function buildOptions(worker, installation, report, target, out) {
  const { node, nginx } = JSON.parse(report).images;
  requirePrivate(targets.includes(target) && worker.installation === installation && id.test(installation) &&
    worker.report === hash(report) && [node, nginx, worker.verifier, worker.builder].every(digest) &&
    worker.memory === 2 ** 31 && worker.swap === 0 && worker.cpus === 1 && worker.pids === 384 &&
    worker.parallelism === 1 && worker.privileged === false && worker.exclusive === true &&
    worker.logBytes === (10 << 20) && worker.logFiles === 3 && Number.isSafeInteger(worker.freeBytes) &&
    worker.freeBytes >= 8 * 1024 ** 3);
  requirePrivate([worker.diagnostics, worker.consoleInvite, worker.sourceOffer].every(v => v === undefined || typeof v === "boolean"));
  const signup = worker.profile === "signup";
  requirePrivate(signup ? worker.disposable === true : worker.profile === undefined || worker.profile === "private");
  const params = { NODE_SHA256: node, NGINX_SHA256: nginx, VERIFIER_SHA256: worker.verifier, ...profile(worker.origins),
    VITE_REFREF_SIGNUP_FIXTURE: String(signup), VITE_DISABLE_SIGN_UP: String(!signup),
    VITE_REFREF_SOURCE_OFFER: String(worker.sourceOffer === true),
    VITE_REFREF_LOCAL_DIAGNOSTICS: String(worker.diagnostics === true), VITE_CONSOLE_INVITE_ENABLED: String(worker.consoleInvite === true) };
  return ["--addr", `unix://${base}/${installation}/buildkit.sock`, "build", "--frontend", "dockerfile.v0",
    "--local", `context=${source}`, "--local", `dockerfile=${source}`, "--local", "admission=/admission",
    "--opt", "context:admission=local:admission", "--opt", "force-network-mode=none", "--opt", `target=${target}`,
    ...Object.entries(params).flatMap(([key,value]) => ["--opt", `build-arg:${key}=${value}`]),
    "--opt", "attest:provenance=mode=max", "--output", `type=oci,dest=${out}/${target}.oci.tar`,
    "--metadata-file", `${out}/${target}.json`];
}

export function composeOptions(dir, installation, pins, origins, release = {}, manifest) {
  const { workerEnabled = true, teamMemberLimit = 100, pendingInviteLimit = 100 } = release;
  requirePrivate(typeof workerEnabled === "boolean" &&
    [teamMemberLimit, pendingInviteLimit].every(value => Number.isSafeInteger(value) && value > 0));
  const mailDestination = parseMailDestination(release.mailDestination);
  let network;
  if (release.network !== undefined) {
    requirePrivate(Buffer.isBuffer(manifest) && manifest.length && isDeepStrictEqual(release, JSON.parse(manifest)) &&
      release.installation === installation && isDeepStrictEqual(origins, release.origins) &&
      targets.every(key => pins[key] === release.images?.[key]) &&
      release.network && !Object.hasOwn(release.network, "manifestSha256"));
    network = { ...release.network, manifestSha256: hash(manifest) };
    privateScope(installation, release.lease, Boolean(origins?.classic), mailDestination, network);
  }
  const { diagnostics = false, consoleInvite, payoutNamespace, source: offer } = release;
  if (offer !== undefined) requirePrivate(offer && offer.rightsReviewed === true && digest(offer.sha256) &&
    typeof offer.commit === "string" && /^[a-f0-9]{40}$/.test(offer.commit) && offer.commit === release.commit &&
    offer.path === `/source/refref-${offer.commit}.tar`);
  requirePrivate(id.test(installation) && typeof diagnostics === "boolean");
  if (consoleInvite !== undefined) requirePrivate(consoleInvite && Object.keys(consoleInvite).length === 2 &&
    [consoleInvite.projectId, consoleInvite.programId].every(value => typeof value === "string" && /^[a-zA-Z0-9._-]{1,200}$/.test(value)));
  if (payoutNamespace !== undefined) requirePrivate(typeof payoutNamespace === "string" && /^[a-zA-Z0-9._-]{1,100}$/.test(payoutNamespace));
  const { cookieSameSite = "lax" } = release;
  requirePrivate((cookieSameSite === "lax" || cookieSameSite === "none") &&
    (release.profile === undefined || release.profile === "private") && !release.disposable);
  const project = `private-${installation}`;
  return { project, mailDestination, network, prefix: ["compose", "--env-file", "/dev/null", "-p", project,
    "-f", "compose.private.yml", "-f", "docker-compose.mail.yml",
    ...(diagnostics ? ["-f", "compose.diagnostics.yml"] : []),
    ...(offer ? ["-f", "compose.source.yml"] : []),
    "--profile", "private", "--profile", "tools"], env: {
    PATH: "/usr/bin:/bin", HOME: "/nonexistent", DOCKER_CONFIG: "/nonexistent",
    DOCKER_HOST: `unix://${base}/${installation}/engine.sock`, REFREF_INSTALLATION_ID: installation,
    REFREF_MAIL_FILE: mailMount(dir), REFERRAL_WORKER_ENABLED: String(workerEnabled),
    REFREF_TEAM_MEMBER_LIMIT: String(teamMemberLimit), REFREF_PENDING_INVITE_LIMIT: String(pendingInviteLimit),
    WEBHOOK_ALLOWED_ORIGINS: network?.webhookDestinations?.map(route => route.origin).join(",") ?? "",
    REFREF_SECRET_DIR: join(dir, "mounts"), REFREF_OWNER_DIR: join(dir, "owner"), ...profile(origins),
    AUTH_COOKIE_SAME_SITE: cookieSameSite,
    ...(diagnostics ? { REFREF_LOCAL_DIAGNOSTICS: "true", REFREF_DIAGNOSTICS_DIR: join(dir, "diagnostics") } : {}),
    ...(consoleInvite ? { CONSOLE_INVITE_PROJECT_ID: consoleInvite.projectId, CONSOLE_INVITE_PROGRAM_ID: consoleInvite.programId } : {}),
    ...(payoutNamespace ? { PAYOUT_MANUAL_EXECUTION_NAMESPACE: payoutNamespace } : {}),
    ...(offer ? { REFREF_SOURCE_COMMIT: offer.commit } : {}),
    ...Object.fromEntries(["postgres", ...targets].map(name => [`REFREF_${name.toUpperCase()}_SHA256`, pins[name]])),
  } };
}

// Only the checked engine can supply a Compose network name. On subsequent
// inspections resolve that name back to the admitted ID, including after up.
export function checkBillingDeployment({ network, prefix, env }, readDocker, attached) {
  const bridge = network?.billingBridge;
  if (!bridge) return;
  const { id, members } = bridge;
  const expected = attached ? [...members, readDocker(...prefix, "ps", "--quiet", "--no-trunc", "gateway").trim()] : members;
  const selected = env.REFREF_BILLING_NETWORK;
  const result = JSON.parse(readDocker("network", "inspect", selected ?? id));
  requirePrivate(Array.isArray(result) && result.length === 1);
  const name = checkedBillingBridge(result[0], id, expected);
  if (selected) requirePrivate(selected === name);
  else {
    env.REFREF_BILLING_NETWORK = name;
    prefix.push("-f", "docker-compose.referrals.yml");
  }
}

export function statusRows(data, project) {
  return data.split("\n").filter(Boolean).map(line => {
    const { Project, Service: service, State: state, Health: health } = JSON.parse(line);
    requirePrivate(Project === project && ["database", "bootstrap", ...targets].includes(service) &&
      ["created", "restarting", "running", "removing", "paused", "exited", "dead"].includes(state) &&
      ["", "healthy", "unhealthy", "starting"].includes(health));
    return { service, state, health };
  });
}

// No raw lines: even the error message, SQL and request id can contain user input.
export function safeLog(data) {
  const rows = [];
  for (const line of data.split("\n")) {
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z) (.*)$/.exec(line);
    if (!match) continue;
    const row = { at: match[1] };
    let event;
    try { event = JSON.parse(match[2]); } catch { /* not structured */ }
    if ([10,20,30,40,50,60].includes(event?.level)) row.level = event.level;
    if (["GET","POST","PATCH","DELETE","OPTIONS","HEAD","PUT"].includes(event?.req?.method)) row.method = event.req.method;
    const status = event?.res?.statusCode;
    if (Number.isInteger(status) && status >= 100 && status <= 599) row.status = status;
    rows.push(row);
  }
  return rows.sort((a,b) => Date.parse(a.at) - Date.parse(b.at)).slice(-100);
}

// A build produces a complete OCI set for independent admission. Never load
// or tag it on the machine running the checkout, or switch the running set.
async function build(dir, worker, report, installation, invoke, fence) {
  const destination = mkdtempSync(join(dir, "candidate-"));
  const images = {};
  try {
    const client = trusted("/opt/refref/bin/buildctl");
    trusted(join(worker, "buildkit.sock"), "isSocket");
    for (const target of targets) {
      const limits = approved(join(worker, "builder.json"));
      requirePrivate(limits.installation === installation && limits.report === hash(report));
      requirePrivate(hash(readFileSync(client)) === limits.client);
      const args = buildOptions(limits, installation, report, target, destination);
      await fence(limits);
      await invoke(client, args, { PATH: "/opt/refref/bin:/usr/bin:/bin", HOME: "/nonexistent" });
      const info = JSON.parse(readFileSync(join(destination, `${target}.json`), "utf8"));
      const pin = info["containerimage.digest"];
      requirePrivate(typeof pin === "string" && /^sha256:[0-9a-f]{64}$/.test(pin) &&
        lstatSync(join(destination, `${target}.oci.tar`)).size > 0);
      images[target] = pin.slice(7);
      await fence(limits);
    }
    const summary = { installation, report: hash(report), images };
    writeFileSync(join(destination, "candidate.json"), JSON.stringify(summary),
      { mode: 0o600, flag: "wx", flush: true });
    return { candidate: destination, ...summary };
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function privateCommand(command, dir, invoke) {
  requirePrivate(process.geteuid() === 1000 && realpathSync(dir) === dir);
  privateDirectory(dir);
  const installation = original(join(dir, "installation")).trimEnd();
  requirePrivate(id.test(installation));
  trusted(base, "isDirectory");
  const worker = trusted(join(base, installation), "isDirectory");
  const lock = join(dir, "operator.lock");
  mkdirSync(lock, { mode: 0o700 });
  try {
    const report = readFileSync("/admission/report.json");
    if (command === "build") return await build(dir, worker, report, installation, invoke,
      permit => privateFence(installation, permit.lease, Boolean(permit.origins?.classic), null));
    const active = join(dir, "active.json");
    const manifestPath = join(worker, "images.json");
    const manifest = readFileSync(trusted(manifestPath));
    const release = JSON.parse(manifest);
    const images = verifiedSet(report, installation, release);
    trusted(join(worker, "engine.sock"), "isSocket");
    const options = composeOptions(dir, installation, images, release.origins, release, manifest);
    const { env, prefix, project, mailDestination, network } = options;
    const readDocker = (...args) => execFileSync(docker, args, { cwd: source, env,
      stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, encoding: "utf8", maxBuffer: 8 << 20 });
    const read = (...args) => readDocker(...prefix, ...args);
    async function fence(attached) {
      await privateFence(installation, release.lease, Boolean(release.origins?.classic), mailDestination, network);
      if (network) requirePrivate(manifest.equals(readFileSync(trusted(manifestPath))));
      checkBillingDeployment(options, readDocker, attached);
    }
    const ps = () => statusRows(read("ps", "--all", "--format", "json"), project);
    const compose = (...args) => invoke(docker, [...prefix, ...args], env);
    const mounts = join(dir, "mounts");
    const activeVersion = mailHash => JSON.stringify({ installation, report: release.report, images, origins: profile(release.origins),
      lease: release.lease, mailDestination, mailHash, workerEnabled: env.REFERRAL_WORKER_ENABLED === "true",
      networkManifestSha256: network?.manifestSha256,
      teamMemberLimit: Number(env.REFREF_TEAM_MEMBER_LIMIT), pendingInviteLimit: Number(env.REFREF_PENDING_INVITE_LIMIT),
      diagnostics: release.diagnostics, consoleInvite: release.consoleInvite, payoutNamespace: release.payoutNamespace,
      cookieSameSite: env.AUTH_COOKIE_SAME_SITE,
      source: release.source });
    let previous;
    try { previous = original(active, 8192); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const status = () => {
      const current = previous ? JSON.parse(previous) : null;
      requirePrivate(!current || (current.installation === installation && digest(current.report) &&
        current.networkManifestSha256 === network?.manifestSha256));
      return { project, version: current?.report ?? null, origins: profile(release.origins), services: ps() };
    };
    if (command === "status") {
      if (network) await fence(Boolean(previous));
      return status();
    }
    if (command === "logs") return safeLog(read("logs", "--timestamps", "--no-color", "--no-log-prefix", "--tail", "100"));
    if (command === "down") {
      // An expired lease or an unexpected peer must not prevent shutdown.
      try {
        if (network) await fence(Boolean(previous));
      } finally {
        await compose("down", "--timeout", "40");
        rmSync(mounts, { recursive: true, force: true });
        rmSync(active, { force: true });
        checkBillingDeployment(options, readDocker, false);
      }
      return { project, stopped: true };
    }
    await fence(Boolean(previous));
    // Never stage over an interrupted first start. Take that project down explicitly.
    if (!previous) requirePrivate(command === "up" && ps().length === 0);
    const version = activeVersion(stageMail(dir, installation, mailDestination, Boolean(previous)));
    const healthy = rows => ["database", "backend", "assets", "gateway"].every(service =>
      rows.some(row => row.service === service && row.state === "running" && row.health === "healthy"));
    if (command === "bootstrap") {
      requirePrivate(previous === version && healthy(ps()));
      await compose("run", "--rm", "--no-deps", "--pull", "never", "-T", "bootstrap");
      await fence(true);
      const owner = JSON.parse(original(join(dir, "owner/owner.json"), 1024));
      requirePrivate(owner.installation === installation && owner.userId && owner.workspaceId);
      return { project, verifiedOwner: true };
    }
    requirePrivate(command === "up");
    if (previous) {
      const current = status();
      requirePrivate(previous === version && healthy(current.services));
      return current;
    }
    const required = new Set([`postgres:16-alpine@sha256:${images.postgres}`,
      ...targets.map(key => `local/refref-${key}@sha256:${images[key]}`)]);
    for (const ref of required) {
      const names = JSON.parse(execFileSync(docker, ["image", "inspect", ref, "--format", "{{json .RepoDigests}}"],
        { env, timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      requirePrivate(Array.isArray(names) && names.includes(ref.replace(":16-alpine@", "@")));
    }
    if (release.diagnostics) privateDirectory(join(dir, "diagnostics"));
    stageSecrets(dir);
    stageTLS(dir, Object.values(profile(release.origins)));
    if (release.source) {
      const archive = trusted(join(worker, "source.tar"));
      requirePrivate(lstatSync(archive).size <= 512 * 1024 * 1024);
      const bytes = readFileSync(archive);
      requirePrivate(hash(bytes) === release.source.sha256);
      const page = `<!doctype html><html lang="en"><title>Corresponding Source</title><a href="${release.source.path}">Download Corresponding Source</a></html>`;
      for (const [file, content] of [["source.html", page], ["source.tar", bytes]]) {
        const path = join(mounts, file);
        writeFileSync(path, content, { flag: "wx", mode: 0o600 });
        chmodSync(path, 0o444);
      }
    }
    await compose("config", "--quiet");
    const start = (...services) => compose("up", "--no-build", "--pull", "never", "-d", "--no-deps",
      "--wait", "--wait-timeout", "120", ...services);
    await start("database");
    await compose("run", "--rm", "--no-deps", "--pull", "never", "-T", "migrate");
    let rows;
    try {
      if (network) await fence(false);
      await start("backend", "assets");
      await fence(false);
      await start("gateway");
      await fence(true);
      rows = ps();
      requirePrivate(healthy(rows));
    } catch (error) {
      // Never leave an unverified listener or sending worker running.
      execFileSync(docker, [...prefix, "stop", "--timeout", "10", "gateway", "backend"],
        { cwd: source, env, timeout: 20_000, stdio: "ignore" });
      throw error;
    }
    const temporary = join(dir, `active-${randomUUID()}.tmp`);
    writeFileSync(temporary, version, { mode: 0o600, flag: "wx", flush: true });
    renameSync(temporary, active);
    return { project, version: release.report, origins: profile(release.origins), services: rows };
  } finally { rmSync(lock, { recursive: true }); }
}
