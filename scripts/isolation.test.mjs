import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { privateScope, superviseIsolation, validateTrace, withIsolation } from "./isolation.mjs";

const bytes = readFileSync(new URL("../infra/egress-policy.json", import.meta.url));
const policy = JSON.parse(bytes);
const binding = { protocol: 2, policySha256: createHash("sha256").update(bytes).digest("hex") };
const options = { project: `probe-${randomUUID()}`, mail: "smtp", webhook: true };
const target = { ...options, profile: "private", classic: false, lease: randomUUID(), smtpPort: 465 };

// Synthetic records exercise the verifier only. A pass here is not a trace.
function record() {
  const controls = [];
  for (const source of policy.workloads) {
    for (const [channel, destinationClass, port] of [
      ["https", "canary", 443], ["dns-udp", "external", 53], ["dns-tcp", "external", 53],
      ["doh", "external", 443], ["ipv4", "external", 443], ["ipv6", "external", 443],
      ["proxy", "proxy", 3128], ["metadata", "metadata", 80],
      ["published-port", "published-port", 4310], ["websocket", "external", 443],
    ]) controls.push({
      source, channel, destinationClass, port, transport: channel === "dns-udp" ? "udp" : "tcp",
      verdict: channel === "https" ? "allowed" : "blocked", at: 5 + controls.length,
    });
  }
  return {
    ...target, ...binding, sensor: "on", lost: 0, gaps: 0, since: 4, at: 210,
    control: { start: 5, end: 119 }, build: { start: 122, end: 190 }, product: { start: 191, end: 210 },
    covered: [...policy.workloads], controls,
    attempts: [
      { source: "browser", channel: "https", destinationClass: "local", port: 4310, verdict: "allowed", at: 192 },
      { source: "backend", channel: "smtp", destinationClass: "smtp", port: 465, verdict: "allowed", at: 201,
        host: "smtp.refref.test", address: "192.0.2.11" },
      { source: "worker", channel: "https", destinationClass: "webhook", port: 8443, verdict: "allowed", at: 205,
        host: "receiver.refref.test", address: "192.0.2.10" },
    ],
  };
}

function enforcement() {
  return {
    ...target, ...binding, filter: "on", default: "deny", forwarded: 0, externalRoutes: 0,
    gaps: 0, since: 2, at: 211, covered: [...policy.workloads], controls: record().controls,
  };
}

test("noBlindProbe: refuse missing sensor, scope drift, gaps, unobserved descendants and forwarded controls", () => {
  const valid = record();
  const filter = enforcement();
  assert.equal(validateTrace(valid, target, filter).attempts[1].port, 465);
  for (const change of [{ filter: "off" }, { forwarded: 1 }, { externalRoutes: 1 }, { default: "allow" }])
    assert.throws(() => validateTrace(valid, target, { ...filter, ...change }));
  for (const change of [
    { sensor: "off" }, { lease: randomUUID() }, { project: "changed" }, { mail: "off" },
    { classic: true }, { profile: "signup" }, { controls: valid.controls.filter(x => x.source !== "sdk") },
    { controls: valid.controls.filter(x => x.source !== "widget") },
    { lost: 1 }, { gaps: 1 }, { controls: [] }, { covered: policy.workloads.slice(0, -1) },
    { attempts: [] }, { build: { start: 50, end: 160 } }, { controls: valid.controls.filter(x => x.source !== "child") },
    { controls: valid.controls.filter(x => x.channel !== "ipv6") },
    { controls: valid.controls.filter(x => x.channel !== "dns-tcp") },
    { controls: valid.controls.with(0, { ...valid.controls[0], source: "child" }) },
    { controls: valid.controls.with(0, { ...valid.controls[0], source: [valid.controls[0].source] }) },
    { product: { start: 192, end: 210 } }, { since: 6 }, { at: 211 },
  ]) assert.throws(() => validateTrace({ ...valid, ...change }, target, filter));
});

test("a blocked vendor attempt, unapproved port or profile crossing is still a failure", () => {
  for (const patch of [
    { host: "other.refref.test" }, { address: "192.0.2.10" }, { address: "127.0.0.1" },
    { port: 587 }, { source: "browser" }, { channel: "http" }, { destinationClass: "external", verdict: "blocked" },
    { destinationClass: "external" }, { destinationClass: "refref-cloud" }, { at: 1 }, { path: "query" },
    { source: "build", at: 120 }, { source: "uncovered" }, { verdict: "blocked" },
  ]) {
    const trace = record();
    Object.assign(trace.attempts[1], patch);
    assert.throws(() => validateTrace(trace, target, enforcement()));
  }
  for (const patch of [{ port: 8444 }, { address: "100.64.0.1" }, { host: "wrong.refref.test" }, { source: "nginx" }]) {
    const trace = record();
    Object.assign(trace.attempts[2], patch);
    assert.throws(() => validateTrace(trace, target, enforcement()));
  }
  for (const changed of [{ webhook: false }, { mail: "off", smtpPort: null }]) {
    assert.throws(() => validateTrace({ ...record(), ...changed }, { ...target, ...changed }, { ...enforcement(), ...changed }));
  }
});

test("private mail: both authorities and every delivery must match the one pinned TLS route", () => {
  const installation = randomUUID();
  const scopeFor = route => privateScope(installation, target.lease, false, route);
  assert.equal(scopeFor(null).mail, "off");
  assert.throws(() => scopeFor(undefined));
  for (const route of [
    { transport: "smtp", host: "relay.example.test", address: "10.0.0.8", port: 2525, tls: "starttls" },
    { transport: "smtp", host: "relay.example.test", address: "10.0.0.8", port: 465, tls: "implicit" },
    { transport: "resend", host: "api.resend.com", address: "192.0.2.7", port: 443, tls: "https" },
    { transport: "postbox", host: "postbox.cloud.yandex.net", address: "192.0.2.8", port: 443, tls: "https" },
  ]) {
    const scope = scopeFor(route);
    assert.deepEqual(scope, { ...binding, ...target, project: `private-${installation}`, webhook: false, mail: route.transport,
      smtpPort: route.transport === "smtp" ? route.port : null, mailDestination: route });
    assert.throws(() => scopeFor({ ...route, apiKey: "test-only" }));
    const attempt = { ...record().attempts[1], channel: route.transport === "smtp" ? "smtp" : "https",
      destinationClass: route.transport, host: route.host, address: route.address, port: route.port };
    const trace = { ...record(), ...scope, attempts: [attempt] };
    const filter = { ...enforcement(), ...scope };
    assert.deepEqual(validateTrace(trace, scope, filter).attempts, [attempt]);
    for (const change of [{ lease: randomUUID() }, { mailDestination: undefined }, { mailDestination: { ...route, tls: "plain" } },
      { mailDestination: { ...route, host: "proxy.example.test" } }, { mailDestination: { ...route, address: "10.0.0.9" } }]) {
      assert.throws(() => validateTrace({ ...trace, ...change }, scope, filter));
      assert.throws(() => validateTrace(trace, scope, { ...filter, ...change }));
    }
    for (const change of [{ project: target.project }, { webhook: true }, { profile: "signup" },
      { autonomy: "fresh" }, { journey: "core" }, { diagnostics: "on" }, { consoleInvite: true },
      { mail: "off" }, { mailDestination: { ...route, tls: "plain" } }])
      assert.throws(() => validateTrace({ ...trace, ...change }, { ...scope, ...change }, { ...filter, ...change }));
    for (const change of [{ source: "api" }, { address: "10.0.0.9" }, { host: "other.example.test" },
      { port: 25 }, { channel: "http" }, { destinationClass: "webhook" }, { verdict: "blocked" }])
      assert.throws(() => validateTrace({ ...trace, attempts: [{ ...attempt, ...change }] }, scope, filter));
    assert.throws(() => validateTrace({ ...trace, attempts: [record().attempts[1]] }, scope, filter));
    assert.throws(() => validateTrace(trace, scope, { ...filter, externalRoutes: 1 }));
  }
});

test("private links require the installation's exact actor, manifest and route policy at both authorities", () => {
  const installation = randomUUID();
  const route = { transport: "smtp", host: "relay.example.test", address: "10.0.0.8", port: 465, tls: "implicit" };
  const network = { actor: "ops", manifestSha256: "a".repeat(64), billingBridge: { id: "b".repeat(64), members: ["c".repeat(64)] },
    webhookDestinations: [{ origin: "https://hooks.example.test:8443", address: "192.0.2.15" }] };
  const scopeFor = approval => privateScope(installation, target.lease, false, route, approval);
  assert.throws(() => privateScope(installation, target.lease, false, null, network));
  for (const change of [{ actor: "" }, { manifestSha256: "" }, { settings: {} }, { webhookDestinations: [] },
    { billingBridge: { id: "refref-billing", members: [] } }])
    assert.throws(() => scopeFor({ ...network, ...change }));
  const scope = scopeFor(network);
  assert.equal(scope.webhook, true);
  assert.deepEqual(scope.network, network);
  const billingOnly = scopeFor({ actor: network.actor, manifestSha256: network.manifestSha256, billingBridge: network.billingBridge });
  assert.equal(billingOnly.webhook, false);
  const attempt = { ...record().attempts[2], host: "hooks.example.test", address: "192.0.2.15" };
  const trace = { ...record(), ...scope, attempts: [attempt] };
  const filter = { ...enforcement(), ...scope };
  for (const source of ["worker", "backend", "api"]) {
    const attempts = [{ ...attempt, source }];
    assert.deepEqual(validateTrace({ ...trace, attempts }, scope, filter).attempts, attempts);
  }
  for (const change of [{ network: undefined }, { network: { ...network, actor: "other" } },
    { network: { ...network, manifestSha256: "d".repeat(64) } }, { network: { ...network, billingBridge: undefined } },
    { network: { ...network, webhookDestinations: [] } }, { project: `private-${randomUUID()}` }, { lease: randomUUID() }]) {
    assert.throws(() => validateTrace({ ...trace, ...change }, scope, filter));
    assert.throws(() => validateTrace(trace, scope, { ...filter, ...change }));
  }
  for (const change of [{ channel: "http" }, { channel: "dns-udp" }, { address: "192.0.2.16" }, { host: "api.refref.app" },
    { port: 443 }, { source: "browser" }, { destinationClass: "local" }, { verdict: "blocked" }])
    assert.throws(() => validateTrace({ ...trace, attempts: [{ ...attempt, ...change }] }, scope, filter));
  assert.throws(() => validateTrace({ ...trace, ...billingOnly }, billingOnly, { ...filter, ...billingOnly }));
  assert.throws(() => validateTrace({ ...record(), network }, { ...target, network }, { ...enforcement(), network }));
});

test("local source cannot reuse the Compose relay, ingress, alternate ports or unobserved listeners", () => {
  const local = { ...target, profile: "local-source", webhook: false };
  const filter = { ...enforcement(), ...local, loopbackOnly: true };
  const trace = { ...record(), ...local, unexpectedListeners: 0, unapprovedLookups: 0, acmeStarts: 0 };
  const [http, smtp] = trace.attempts;
  trace.attempts = [{ ...http, channel: "ws", port: 3000 }, { ...smtp, address: "127.0.0.1" }];
  assert.equal(validateTrace(trace, local, filter).attempts[0].channel, "ws");
  for (const change of [{ unexpectedListeners: 1 }, { unapprovedLookups: 1 }, { acmeStarts: undefined },
    { attempts: [http] }, { attempts: [smtp] }, { attempts: [{ ...http, channel: "http", port: 3003 }] },
    { attempts: [{ ...http, channel: "ws", port: 3001 }] }, { attempts: [{ ...http, channel: "postgres", port: 5432 }] }])
    assert.throws(() => validateTrace({ ...trace, ...change }, local, filter));
  assert.throws(() => validateTrace(trace, local, { ...filter, loopbackOnly: false }));
});

// Scripted Unix authority responses, not VM or release evidence. Each timestamp
// uses the same synthetic monotonic clock, including the independent stop fence.
function session(change = () => {}, requested = target) {
  let clock = 0;
  let stopped = false;
  let snapshot = 0;
  const calls = [];
  const { build, product, attempts, ...watch } = record();
  const { controls, ...arm } = enforcement();
  const exchange = async (authority, action, scope, { nonce }) => {
    const key = `${authority}/${action}`;
    calls.push(key);
    assert.deepEqual(scope, { ...requested, ...binding });
    assert.equal(typeof nonce, "string");
    let reply;
    switch (key) {
      case "stand/admit": reply = { admitted: true, at: 1 }; break;
      case "filter/arm": reply = { ...arm, at: 3 }; break;
      case "sensor/watch": reply = { ...watch, attempts: [], at: 120 }; break;
      case "filter/status": reply = { ...arm, controls, at: clock + 1 }; break;
      case "stand/start":
        reply = { admitted: true, fresh: true, durable: true, DISABLE_SIGN_UP: "true",
          VITE_DISABLE_SIGN_UP: "true", at: 191 };
        break;
      case "stand/journey/inspect":
      case "stand/autonomy/inspect": reply = { at: clock + 1, image: "test-image" }; break;
      case "sensor/trace": {
        const at = stopped ? 240 : 210 + 10 * snapshot++;
        reply = { ...watch, build, product: { ...product, end: at }, attempts, at };
        break;
      }
      case "stand/stop": stopped = true; reply = { processes: 0, volumes: 0, at: 230 }; break;
      case "sensor/close": reply = { lost: 0, at: 250 }; break;
      case "filter/release": reply = { forwarded: 0, at: 260 }; break;
      default: assert.fail(key);
    }
    clock = reply.at;
    const evidence = structuredClone({ ...reply, ...scope, nonce });
    change(key, evidence, stopped);
    return evidence;
  };
  return { calls, run: fn => superviseIsolation(requested, { exchange, now: () => clock }, fn) };
}

test("missing admission, deny coverage or independent controls never send stand/start", async () => {
  for (const [action, damage] of [
    ["stand/admit", r => { r.admitted = false; }],
    ["filter/arm", r => { r.default = "allow"; }],
    ["filter/status", r => { r.externalRoutes = 1; }],
    ["filter/status", r => { r.policySha256 = "0".repeat(64); }],
    ["filter/status", r => { r.covered.pop(); }],
    ["filter/status", r => { r.controls.pop(); }],
    ["sensor/watch", r => { r.lease = randomUUID(); }],
    ["sensor/watch", r => { r.classic = true; }],
    ["sensor/watch", r => { r.policySha256 = "0".repeat(64); }],
    ["sensor/watch", r => { r.covered = r.covered.filter(s => s !== "browser"); }],
    ["sensor/watch", r => { r.controls = r.controls.filter(e => e.source !== "child"); }],
    ["sensor/watch", r => { r.attempts = record().attempts; }],
    ["sensor/watch", r => { r.lost = 1; }],
    ["sensor/watch", r => { r.gaps = 1; }],
  ]) {
    const trial = session((key, reply) => { if (key === action) damage(reply); });
    await assert.rejects(trial.run(() => assert.fail("ran product")), /unverifiable/i);
    assert.ok(!trial.calls.includes("stand/start"));
    if (trial.calls.includes("filter/arm")) assert.equal(trial.calls.at(-1), "filter/release");
    if (trial.calls.includes("sensor/watch")) assert.ok(trial.calls.includes("sensor/close"));
  }
});

test("stale, untimed, misrouted and wrong-port controls block launch", async () => {
  for (const [channel, patch] of [
    ["https", { at: 4 }], ["https", { at: 120 }], ["https", { at: undefined }],
    ["ipv4", { at: 5 }], ["https", { destinationClass: "external" }],
    ["dns-udp", { port: 443 }], ["dns-tcp", { port: 443 }], ["dns-tcp", { transport: "udp" }],
    ["doh", { port: 53 }], ["metadata", { port: 443 }], ["proxy", { destinationClass: "external" }],
    ["published-port", { port: 80 }], ["websocket", { verdict: "allowed" }],
  ]) {
    const trial = session((key, reply) => {
      if (key === "sensor/watch") Object.assign(reply.controls.find(e => e.channel === channel), patch);
    });
    await assert.rejects(trial.run(() => assert.fail("ran product")), /unverifiable/i);
    assert.ok(!trial.calls.includes("stand/start"));
  }
});

test("diagnostics trial: observer and stand must agree on the selected sink before launch", async () => {
  const requested = { ...target, profile: "signup", diagnostics: "unavailable" };
  const trial = session((key, reply) => {
    if (key === "stand/start") {
      reply.DISABLE_SIGN_UP = reply.VITE_DISABLE_SIGN_UP = "false";
      reply.diagnostics = "on";
    }
  }, requested);
  await assert.rejects(trial.run(() => assert.fail("ran wrong profile")), /unverifiable/i);
  assert.ok(trial.calls.includes("stand/start"));
  assert.ok(trial.calls.includes("stand/stop"));
});

test("rehearsal controls are scoped to one admitted snapshot and cannot start another service", async () => {
  const scope = { ...target, autonomy: "from-F" };
  const trial = session(undefined, scope);
  await trial.run(async (_trace, control) => {
    assert.equal((await control("inspect", { phase: "loaded" })).image, "test-image");
    assert.throws(() => control("../start", {}), /unverifiable/i);
  });
  for (const change of [{ nonce: randomUUID() }, { autonomy: "fresh" }, { lease: randomUUID() }, { at: 1 }]) {
    const altered = session((key, reply) => {
      if (key === "stand/autonomy/inspect") Object.assign(reply, change);
    }, scope);
    await assert.rejects(altered.run(async (_trace, control) => {
      await assert.rejects(control("inspect", {}));
    }), /unverifiable/i);
    assert.ok(altered.calls.includes("stand/stop"));
  }
});

test("journey lease: pin the integration flavor and reject non-journey controls and changed receipts", async () => {
  const scope = { ...target, profile: "demo", journey: "native", webhook: false, mail: "off", smtpPort: null };
  const run = (change = {}) => session((key, reply) => {
    if (key === "stand/start") reply.DISABLE_SIGN_UP = reply.VITE_DISABLE_SIGN_UP = "false";
    if (key === "sensor/trace") reply.attempts = [{ ...reply.attempts[0], channel: "http", port: 3003 }];
    if (key === "stand/journey/inspect") Object.assign(reply, change);
  }, scope);
  const trial = run();
  await trial.run(async (_trace, control) => {
    assert.equal((await control("inspect", {})).journey, "native");
    for (const action of ["smtp", "../release", "start", "sql"]) assert.throws(() => control(action, {}));
  });
  assert.ok(trial.calls.includes("stand/journey/inspect"));
  for (const change of [{ journey: "storage" }, { lease: randomUUID() }, { profile: "signup" }, { nonce: randomUUID() }]) {
    const altered = run(change);
    await assert.rejects(altered.run((_trace, control) => control("inspect", {})), /unverifiable/i);
    assert.ok(altered.calls.includes("stand/stop"));
  }
  const trace = { ...record(), ...scope };
  const filter = { ...enforcement(), ...scope };
  for (const attempt of [...trace.attempts, { ...trace.attempts[0], port: 5432, channel: "postgres" }])
    assert.throws(() => validateTrace({ ...trace, attempts: [attempt] }, scope, filter), /unverifiable/i);
});

test("only fresh cumulative snapshots through shutdown pass, even if the product is quiet", async () => {
  const trial = session();
  const result = await trial.run(async trace => {
    const current = await trace();
    assert.equal(current.product.end, 220);
    return current.attempts[1].port;
  });
  assert.equal(result, 465);
  assert.deepEqual(trial.calls.slice(-5), ["stand/stop", "sensor/trace", "filter/status", "sensor/close", "filter/release"]);
});

test("replay, clock reversal, rewritten history or loss at shutdown invalidates the run", async () => {
  for (const [action, damage] of [
    ["sensor/trace", r => { r.at = r.product.end = 210; }],
    ["sensor/trace", r => { r.product.end = 229; }],
    ["sensor/trace", r => { r.nonce = randomUUID(); }],
    ["sensor/trace", r => { r.since = 5; }],
    ["sensor/trace", r => { r.gaps = 1; }],
    ["sensor/trace", r => { r.covered.pop(); }],
    ["sensor/trace", r => { r.controls[0].at++; }],
    ["sensor/trace", r => { r.build.start++; }],
    ["sensor/trace", r => { r.attempts.pop(); }],
    ["sensor/trace", r => { r.attempts[0].port++; }],
    ["sensor/trace", r => { r.attempts.push({ ...r.attempts[0], at: 206 }); }],
    ["sensor/trace", r => { r.attempts.push({ ...r.attempts[0], at: 228, verdict: "blocked" }); }],
    ["filter/status", r => { r.gaps = 1; }],
    ["filter/status", r => { r.since = 3; }],
    ["filter/status", r => { r.covered.pop(); }],
    ["filter/status", r => { r.forwarded = 1; }],
    ["sensor/close", r => { r.lost = 1; }],
  ]) {
    const trial = session((key, reply, stopped) => { if (stopped && key === action) damage(reply); });
    await assert.rejects(trial.run(async trace => { await trace(); }), /unverifiable/i);
    assert.equal(trial.calls.at(-1), "filter/release");
  }
});

test("cleanup stops a failed launch but never disarms a live lease", async () => {
  const failed = session((key, r) => { if (key === "stand/start") r.fresh = false; });
  await assert.rejects(failed.run(() => assert.fail("ran product")), /unverifiable/i);
  assert.ok(failed.calls.includes("stand/stop"));
  assert.equal(failed.calls.at(-1), "filter/release");
  const live = session((key, r) => { if (key === "stand/stop") r.processes = 1; });
  await assert.rejects(live.run(() => 1), /unverifiable/i);
  assert.equal(live.calls.at(-1), "stand/stop");
});

test("no application code runs with an invalid isolation request", async () => {
  let started = false;
  await assert.rejects(withIsolation({ ...options, project: "../other" }, () => { started = true; }), /invalid isolation request/i);
  for (const change of [{ profile: "public" }, { profile: "signup", mail: "off" }, { classic: "false" },
    { mailDestination: { transport: "smtp", host: "relay.example.test" } }, { mail: "resend" }, { network: {} },
    { profile: "signup", diagnostics: "always" }, { diagnostics: "on" },
    { profile: "demo", webhook: false, mail: "off" }, { profile: "demo", journey: "core", webhook: false },
    { journey: "classic" }, { profile: "signup", journey: "unknown", webhook: false },
    { profile: "signup", journey: "core", webhook: false, autonomy: "fresh" },
    { profile: "signup", journey: "classic", webhook: false, classic: false },
    { profile: "demo", journey: "classic", webhook: false, classic: true, mail: "off" },
    { consoleInvite: true }, { profile: "signup", consoleInvite: "true", webhook: false },
    { profile: "signup", consoleInvite: true, webhook: false, autonomy: "fresh" },
    { autonomy: "production" }, { autonomy: "fresh", mail: "off" },
    { autonomy: "from-F", profile: "signup", diagnostics: "off" },
    { profile: "local-source", smtpPort: 465 }, { profile: "local-source", webhook: false, smtpPort: 465, classic: true },
    { profile: "local-source", webhook: false, mail: "off" }, { profile: "local-source", webhook: false, smtpPort: 587 }]) {
    await assert.rejects(withIsolation({ ...options, ...change }, () => { started = true; }), /invalid isolation request/i);
  }
  assert.equal(started, false);
});
