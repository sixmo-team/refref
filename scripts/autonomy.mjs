import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { withIsolation } from "./isolation.mjs";

const policy = JSON.parse(readFileSync(new URL("../infra/egress-policy.json", import.meta.url)));
const { workloads } = policy;
export const profiles = ["fresh", "from-B", "from-F"];
// Only the independently provisioned synthetic owner of this restored lease.
// Sign in through Auth, never inject a cookie or grant a role to a fresh user.
export function ownerOf(stand, workspaceId) {
  const path = join(dirname(stand.caFile), "merchant-owner.json");
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== 0 || file.mode & 0o027 || file.size > 4096 || realpathSync(path) !== path)
    throw new Error("Untrusted merchant account fixture");
  const owner = JSON.parse(readFileSync(path, "utf8"));
  if (owner.workspaceId !== workspaceId || !/^[^@\s]+@[^@\s]+\.test$/.test(owner.email) || !owner.password)
    throw new Error("Wrong merchant account fixture");
  return { email: owner.email, password: owner.password };
}

const cases = {
  noBlindProbe: ["nginx"],
  workerReplay: ["nginx", "backend", "worker"],
  isolatedRecipients: ["nginx", "backend", "worker"],
  localLimits: ["nginx", "backend"],
  smtpRoundTrip: ["browser", "nginx", "backend"],
  badCertificate: ["nginx", "backend"],
  offlineWalk: ["browser", "nginx"],
  landingPrivacy: ["browser", "nginx"],
  classicEmbed: ["browser", "widget", "nginx", "assets", "api"],
  sdkReplay: ["sdk", "nginx", "api", "backend"],
  merchantReplay: ["nginx", "backend"],
};
const counters = ["users", "projects", "events", "purchases", "rewards", "adjustments", "fulfillments"];
const hash = data => createHash("sha256").update(data).digest("hex");
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;
function requireProof(condition, reason) {
  if (!condition) throw new Error(reason);
}

// The controller already validates the independent filter and sensor, canary
// attempts and deny decisions. Also require the two receivers' actual counts.
function inspect(record) {
  requireProof(uuid(record.lease) && uuid(record.volume) && uuid(record.boot) && digest(record.migrations) &&
    count(record.at) && same(record.providers, []), "Unexpected runtime or missing installation identity");
  requireProof(Array.isArray(record.controls) && record.controls.length === workloads.length &&
    workloads.every(source => record.controls.some(c => c.source === source && c.canary === 1 && c.prohibited === 0)),
  "Missing allowed canary or forbidden recipient received data");
  requireProof(count(record.logs.records) && record.logs.records > 0 && record.logs.secretMatches === 0 &&
    record.smtp.plaintext === 0 && record.smtp.captured === 0 && count(record.smtp.tls) && count(record.smtp.rejected),
  "Missing safe logs or unsafe mail delivery");
  requireProof(typeof record.worker.enabled === "boolean" && count(record.worker.passes) &&
    Object.keys(record.db).length === counters.length && counters.every(k => count(record.db[k])), "Missing DB or worker observations");
}

export function checkStand(pins, profile, record) {
  inspect(record);
  const fixtures = profiles.map(key => pins.fixtures[key].fixture);
  requireProof(profiles.includes(profile) && fixtures.every(digest) && new Set(fixtures).size === profiles.length &&
    record.autonomy === profile && record.fixture === pins.fixtures[profile].fixture &&
    digest(pins.image) && pins.image === record.image && digest(pins.tree) && pins.tree === record.tree,
  "Wrong tree, image or restore profile");
  const { history, db, worker } = record;
  requireProof(!worker.enabled && worker.passes === 0 && same(history, pins.fixtures[profile].history), "Wrong starting state");
  if (profile === "fresh") {
    requireProof(history === null && counters.every(k => db[k] === 0), "Nonempty fresh database");
  } else {
    requireProof(db.users > 0 && db.projects > 0 && ["workspaceId", "projectId", "programId", "eventId", "code"]
      .every(k => typeof history?.[k] === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(history[k])), "Missing restored identifiers");
  }
}

// P07b independently checks the file inventory, rights, tree and signature.
// This verifies the actual bytes delivered by the link the browser followed.
export async function sourceBytes(pin, stream) {
  requireProof(digest(pin?.sha256), "Missing approved archive");
  const content = createHash("sha256");
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    requireProof(size <= 512 * 1024 * 1024, "Download exceeds source limit");
    content.update(chunk);
  }
  requireProof(size > 0 && content.digest("hex") === pin.sha256, "Unapproved source download");
}

export function coldNavigation(load) {
  requireProof(load?.status === 200 && load.fromServiceWorker === false && load.fromDiskCache === false &&
    load.fromPrefetchCache === false && load.servedFromCache === false && load.workerStart === 0 &&
    count(load.transferSize) && load.transferSize > 0 && count(load.encodedBodySize) && load.encodedBodySize > 0,
  "No uncached document transfer");
}

export function checkWindow(before, after, trace, name) {
  inspect(after);
  requireProof(Object.hasOwn(cases, name) && ["lease", "volume", "tree", "image", "fixture", "autonomy", "history", "migrations", "controls"]
    .every(k => same(before[k], after[k])) && before.at < after.at && after.logs.records > before.logs.records,
  "Stale evidence or changed installation");
  requireProof(trace?.product?.start <= before.at && trace.product.end >= after.at && Array.isArray(trace.attempts) &&
    trace.covered?.length === workloads.length && workloads.every(w => trace.covered.includes(w)), "Unobserved autonomy window");
  // P02 traces are cumulative. Warm-up, DNS, a previous operation or the
  // canaries themselves cannot supply the positive evidence for this case.
  const attempts = [];
  for (const e of trace.attempts) {
    requireProof(e.verdict === "allowed" && workloads.includes(e.source) && ["local", "smtp", "webhook"].includes(e.destinationClass) &&
      (e.destinationClass !== "webhook" || name === "isolatedRecipients") && count(e.at) && e.at <= trace.product.end,
    "Prohibited product traffic");
    if (e.at > before.at && e.at <= after.at) attempts.push(e);
  }
  requireProof(cases[name].every(source => attempts.some(e => e.source === source &&
    (!["browser", "widget", "sdk"].includes(source) || (e.destinationClass === "local" && e.channel === "https" && e.port === 4310)) &&
    (source !== "nginx" || e.channel === "http") && (source !== "worker" || e.channel === "postgres"))), "Missing product traffic");
  if (name === "sdkReplay") {
    requireProof(after.boot !== before.boot && after.db.events === before.db.events + 2 &&
      after.db.purchases === before.db.purchases + 2, "SDK replay duplicated or missed an invoice");
  }
  if (name === "classicEmbed") {
    requireProof(after.db.events === before.db.events + 1 && after.db.rewards === before.db.rewards + 1 &&
      after.db.purchases === before.db.purchases, "Duplicate or missing widget signup");
  }
  if (!["noBlindProbe", "offlineWalk", "landingPrivacy", "classicEmbed"].includes(name)) {
    requireProof(after.db.users > before.db.users && after.smtp.tls > before.smtp.tls &&
      attempts.some(e => e.destinationClass === "smtp"), "No verified account delivery");
  }
  if (name === "badCertificate") requireProof(after.smtp.rejected > before.smtp.rejected, "Missing TLS failure");
  if (name === "workerReplay" || name === "isolatedRecipients") {
    requireProof(after.boot !== before.boot && after.worker.enabled && after.worker.passes >= 2 &&
      after.db.events > before.db.events && after.db.purchases > before.db.purchases && after.db.rewards > before.db.rewards &&
      after.db.fulfillments > before.db.fulfillments, "No durable worker effect");
    if (name === "isolatedRecipients") requireProof(attempts.some(e => e.destinationClass === "webhook"), "Missing webhook traffic");
  }
  return { covered: trace.covered, start: before.at, end: after.at, attempts };
}

const output = "/run/refref-test/autonomy";
const source = "/run/refref-source";
function admission() {
  const node = "/opt/refref/bin/node";
  requireProof(process.execPath === node && process.getuid?.() !== 0 && !process.env.NODE_OPTIONS &&
    !process.env.NODE_USE_ENV_PROXY && !process.env.PGHOST && !process.env.PGSERVICE &&
    !process.env.DATABASE_URL && !process.env.POSTGRES_URL && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
  "Autonomy requires the isolated P02 runner");
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(line => line.split(" "))
    .filter(row => row[4] === source || row[4]?.startsWith(`${source}/`));
  requireProof(mounts.some(row => row[4] === source) && mounts.every(row => row[5].split(",").includes("ro")), "Missing immutable source");
  const checked = spawnSync(node, ["/opt/refref/scripts/supply.mjs"], {
    cwd: source, env: { PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 600_000,
  });
  requireProof(checked.status === 0, "Independent P02 admission required");
  const { inputs } = JSON.parse(readFileSync("/admission/report.json", "utf8"));
  for (const path of ["scripts/autonomy.mjs", "scripts/autonomy.integration.test.mjs", "scripts/isolation.mjs",
    "apps/core/src/mail.ts", "scripts/packed-sdks.mjs", "apps/e2e/sanity/tests/partner-design.spec.ts",
    "infra/egress-policy.json", "apps/e2e/sanity/tests/autonomy.spec.ts", "apps/e2e/sanity/tests/landing-context.spec.ts",
    "apps/e2e/sanity/tests/classic-embed.spec.ts", "apps/e2e/sanity/fixtures/account.ts", "apps/e2e/playwright.config.ts"]) {
    requireProof(inputs[path] === hash(readFileSync(new URL(`../${path}`, import.meta.url))), "Unadmitted autonomy runner");
  }
  const path = "/run/refref-isolation/autonomy.json";
  const file = lstatSync(path);
  requireProof(realpathSync(path) === path && file.isFile() && file.uid === 0 && !(file.mode & 0o022) && file.size <= 65536,
    "Missing independent fixture pins");
  const pins = JSON.parse(readFileSync(path, "utf8"));
  requireProof(pins.tree === hash(JSON.stringify(Object.entries(inputs).sort())), "Autonomy tree not admitted");
  const dir = lstatSync(output);
  requireProof(realpathSync(output) === output && dir.isDirectory() && dir.uid === process.geteuid() &&
    (dir.mode & 0o7777) === 0o700, "Missing private artifact directory");
  return pins;
}

let pins;
const volumes = new Set();
export async function journey(profile, name, exercise) {
  requireProof(profiles.includes(profile) && Object.hasOwn(cases, name), "Unknown autonomy scenario");
  pins ??= admission();
  const result = await withIsolation({ project: `autonomy-${randomUUID()}`, profile: "signup", autonomy: profile,
    mail: "smtp", classic: true, webhook: name === "isolatedRecipients" }, async stand => {
    const before = await stand.autonomy("inspect", {});
    checkStand(pins, profile, before);
    requireProof(!volumes.has(before.volume), "Stand reused a database volume");
    volumes.add(before.volume);
    try {
      await exercise(stand, before, pins.fixtures[profile], pins.source);
    } catch (error) {
      // Neither Playwright call logs, assertion diffs, tokens nor mail may
      // cross the private boundary. Keep only the failing source location.
      const line = error.stack?.match(/(?:autonomy|landing-context|classic-embed)(?:\.integration\.test\.mjs|\.spec\.ts):(\d+)/)?.[1];
      throw new Error(`${profile}/${name}: operation failed${line ? ` at line ${line}` : ""}`);
    }
    const after = await stand.autonomy("inspect", {});
    const network = checkWindow(before, after, await stand.trace(), name);
    const { tree, image, fixture, volume } = before;
    return { tree, image, fixture, profile, case: name, expected: cases[name],
      observed: { volume, sources: [...new Set(network.attempts.map(e => e.source))],
        tls: after.smtp.tls - before.smtp.tls, passes: after.worker.passes, logRecords: after.logs.records - before.logs.records },
      network, dbBefore: before.db, dbAfter: after.db };
  });
  // A failed post-stop sensor/filter fence must leave no successful artifact.
  const bytes = JSON.stringify({ ...result, verdict: "passed" });
  writeFileSync(`${output}/${profile}-${name}.json`, bytes, { flag: "wx", mode: 0o600 });
  return hash(bytes);
}
