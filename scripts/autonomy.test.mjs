import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { checkStand, checkWindow, coldNavigation, sourceBytes } from "./autonomy.mjs";

// Synthetic input for the rejection boundary only. No stand, release verdict or artifact.
const workloads = ["build", "backend", "api", "refer", "worker", "nginx", "assets", "browser", "sdk", "widget", "child"];
const history = { workspaceId: "merchant", projectId: "store", programId: "readers", eventId: "order", code: "coffee" };
const pins = { tree: "a".repeat(64), image: "b".repeat(64), fixtures: {
  fresh: { fixture: "c".repeat(64), history: null },
  "from-B": { fixture: "d".repeat(64), history },
  "from-F": { fixture: "e".repeat(64), history: { ...history, eventId: "other" } },
} };
function start(profile = "fresh") {
  const n = Number(profile !== "fresh");
  return { tree: pins.tree, image: pins.image, ...pins.fixtures[profile], autonomy: profile,
    lease: randomUUID(), volume: randomUUID(), boot: randomUUID(), at: 100, migrations: "f".repeat(64),
    controls: workloads.map(source => ({ source, canary: 1, prohibited: 0 })), providers: [],
    logs: { records: 5, secretMatches: 0 }, smtp: { tls: 0, plaintext: 0, captured: 0, rejected: 0 },
    worker: { enabled: false, passes: 0 },
    db: { users: n, projects: n, events: 0, purchases: 0, rewards: 0, adjustments: 0, fulfillments: 0 } };
}
function window() {
  const before = start();
  const after = structuredClone(before);
  after.at = 180;
  after.logs.records++;
  after.smtp.tls++;
  after.db.users++;
  const trace = { covered: [...workloads], product: { start: 91, end: 200 }, attempts: [
    { source: "browser", channel: "https", port: 4310, destinationClass: "local", verdict: "allowed", at: 110 },
    { source: "nginx", channel: "http", port: 3004, destinationClass: "local", verdict: "allowed", at: 115 },
    { source: "backend", channel: "smtp", port: 465, destinationClass: "smtp", verdict: "allowed", at: 120,
      address: "192.0.2.11", host: "smtp.refref.test" },
  ] };
  return { before, after, trace };
}

test("threeOrigins: both hosts must share one event and one reward, never a sale", () => {
  const { before, after, trace } = window();
  trace.attempts = trace.attempts.slice(0, 2);
  for (const source of ["api", "assets", "widget"]) trace.attempts.push({ source, channel: source === "widget" ? "https" : "http", port: source === "widget" ? 4310 : 3001,
    destinationClass: "local", verdict: "allowed", at: 130 });
  const check = () => checkWindow(before, after, trace, "classicEmbed");
  after.db.users = 0;
  assert.throws(check);
  after.db.events++;
  assert.throws(check);
  after.db.rewards++;
  assert.equal(check().attempts.length, 5);
  for (const key of ["events", "rewards", "purchases"]) {
    after.db[key]++;
    assert.throws(check);
    after.db[key]--;
  }
  trace.attempts.pop();
  assert.throws(check);
});
test("sdkReplay: two distinct payment facts must survive restart, not four callbacks or an empty probe", () => {
  const { before, after, trace } = window();
  const attempt = { source: "sdk", channel: "https", port: 4310, destinationClass: "local", verdict: "allowed", at: 145 };
  trace.attempts.push({ ...attempt, source: "api", channel: "postgres", port: 5432 });
  const check = () => checkWindow(before, after, trace, "sdkReplay");
  after.db.events += 2;
  after.db.purchases += 2;
  after.boot = randomUUID();
  assert.throws(check);
  trace.attempts.push({ ...attempt, channel: "dns-udp", port: 53 });
  assert.throws(check);
  trace.attempts.push(attempt);
  assert.equal(check().attempts.at(-1).source, "sdk");
  after.db.purchases++;
  assert.throws(check);
});

test("sourceOffer: browser download must match the independent source digest across chunks", async () => {
  const pin = { sha256: createHash("sha256").update("refref-123").digest("hex") };
  const start = Buffer.from("refref-");
  await sourceBytes(pin, [start, Buffer.from("123")]);
  for (const stream of [[], [start], [start, Buffer.from("124")], [start, Buffer.from("1234")]])
    await assert.rejects(sourceBytes(pin, stream), /Unapproved source download/);
  await assert.rejects(sourceBytes(undefined, [start]), /Missing approved archive/);
});

test("noBlindProbe: only pinned empty or imported databases, never a renamed fresh volume", () => {
  for (const profile of ["fresh", "from-B", "from-F"]) {
    const record = start(profile);
    checkStand(pins, profile, record);
    for (const change of [{ history: {} }, { image: pins.tree }, { tree: pins.image }, { volume: null },
      { autonomy: "other" }, { providers: ["Google"] }, { worker: { enabled: true, passes: 1 } },
      { logs: { records: 1, secretMatches: 1 } }, { db: { ...record.db, projects: Number(!record.db.projects) } }])
      assert.throws(() => checkStand(pins, profile, { ...record, ...change }));
  }
  assert.throws(() => checkStand(pins, "from-B", { ...start("from-F"), autonomy: "from-B" }));
  assert.throws(() => checkStand(pins, "from-F", { ...start("from-F"), history }));
  assert.throws(() => checkStand(pins, "from-F", { ...start(), autonomy: "from-F", fixture: pins.fixtures["from-F"].fixture }));
  assert.throws(() => checkStand(pins, "from-B", { ...start("from-B"), history: null }));
  assert.throws(() => checkStand({ ...pins, fixtures: { fresh: pins.fixtures.fresh } }, "fresh", start()));
});

test("noBlindProbe: every workload's canary must arrive and no forbidden bytes may arrive", () => {
  for (const source of workloads) {
    for (const patch of [{ canary: 0 }, { prohibited: 1 }, { source: "build-only" }]) {
      const record = start();
      Object.assign(record.controls.find(c => c.source === source), patch);
      assert.throws(() => checkStand(pins, "fresh", record));
    }
  }
});

test("noBlindProbe: require new attributed product traffic, not a sensor heartbeat, warm-up or blocked attempt", () => {
  const check = ({ before, after, trace }) => checkWindow(before, after, trace, "smtpRoundTrip");
  const network = check(window());
  assert.equal(network.attempts[0].channel, "https");
  for (const corrupt of [
    x => delete x.trace, x => x.trace.attempts.splice(0), x => x.trace.covered.pop(),
    x => x.trace.attempts.shift(), x => x.trace.attempts.pop(), x => x.trace.attempts[0].at = 99,
    x => x.trace.product.end = 175, x => x.trace.attempts[0].port = 443,
    x => x.trace.attempts.push({ ...x.trace.attempts[0], at: 155, verdict: "blocked" }),
    x => x.trace.attempts.push({ ...x.trace.attempts[0], at: 155, destinationClass: "external" }),
    x => x.after.volume = randomUUID(), x => x.after.lease = randomUUID(), x => x.after.autonomy = "from-B",
    x => x.after.smtp.tls = 0, x => x.after.smtp.plaintext++, x => x.after.smtp.captured++,
    x => x.after.logs.secretMatches++, x => x.after.controls[0].prohibited++, x => x.after.db.users--,
  ]) {
    const record = window();
    corrupt(record);
    assert.throws(() => check(record));
  }
  const { before, after, trace } = window();
  assert.throws(() => checkWindow(before, after, trace, "workerReplay"));
  assert.throws(() => checkWindow(before, after, trace, "unknown"));
});

test("cold navigation: reject disk, memory, service worker, revalidated and missing page responses", () => {
  const load = { status: 200, fromServiceWorker: false, fromDiskCache: false, servedFromCache: false,
    fromPrefetchCache: false, transferSize: 900, encodedBodySize: 600, workerStart: 0 };
  coldNavigation(load);
  for (const patch of [{ status: 304 }, { servedFromCache: true }, { fromDiskCache: true }, { fromServiceWorker: true },
    { fromPrefetchCache: true }, { transferSize: 0 }, { encodedBodySize: 0 }, { workerStart: 1 }, { transferSize: undefined }])
    assert.throws(() => coldNavigation({ ...load, ...patch }));
  assert.throws(() => coldNavigation());
});
