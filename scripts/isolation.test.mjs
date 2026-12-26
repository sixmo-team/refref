import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { validateTrace, withIsolation } from "./isolation.mjs";

const policy = JSON.parse(readFileSync(new URL("../infra/egress-policy.json", import.meta.url)));
const options = { project: `probe-${randomUUID()}`, mail: "smtp", webhook: true };
const target = { ...options, profile: "private", classic: false, lease: randomUUID(), smtpPort: 465 };

// Synthetic records exercise the verifier only. A pass here is not a trace.
function record() {
  const controls = [];
  for (const source of policy.workloads) {
    controls.push({ source, channel: "https", verdict: "allowed", destinationClass: "canary", port: 443 });
    for (const channel of policy.negativeControls) controls.push({
      source, channel, verdict: "blocked", destinationClass: "external", port: 443,
    });
  }
  return {
    ...target, filter: "on", sensor: "on", lost: 0, forwarded: 0,
    control: { start: 5, end: 100 }, build: { start: 101, end: 190 }, product: { start: 191, end: 210 },
    covered: policy.workloads, controls,
    attempts: [
      { source: "browser", channel: "https", destinationClass: "local", port: 4310, verdict: "allowed", at: 192 },
      { source: "backend", channel: "smtp", destinationClass: "smtp", port: 465, verdict: "allowed", at: 201,
        host: "smtp.refref.test", address: "192.0.2.11" },
      { source: "worker", channel: "https", destinationClass: "webhook", port: 8443, verdict: "allowed", at: 205,
        host: "receiver.refref.test", address: "192.0.2.10" },
    ],
  };
}

test("noBlindProbe: refuse missing sensor, scope drift, gaps, unobserved descendants and forwarded controls", () => {
  const valid = record();
  assert.equal(validateTrace(valid, target).attempts[1].port, 465);
  for (const change of [
    { sensor: "off" }, { filter: "off" }, { lease: randomUUID() }, { project: "changed" }, { mail: "off" },
    { classic: true }, { profile: "signup" }, { controls: valid.controls.filter(x => x.source !== "sdk") },
    { controls: valid.controls.filter(x => x.source !== "widget") },
    { lost: 1 }, { forwarded: 1 }, { controls: [] }, { covered: policy.workloads.slice(0, -1) },
    { attempts: [] }, { build: { start: 50, end: 160 } }, { controls: valid.controls.filter(x => x.source !== "child") },
    { controls: valid.controls.filter(x => x.channel !== "ipv6") },
    { controls: valid.controls.filter(x => x.channel !== "dns-tcp") },
  ]) assert.throws(() => validateTrace({ ...valid, ...change }, target));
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
    assert.throws(() => validateTrace(trace, target));
  }
  for (const patch of [{ port: 8444 }, { address: "100.64.0.1" }, { host: "wrong.refref.test" }, { source: "nginx" }]) {
    const trace = record();
    Object.assign(trace.attempts[2], patch);
    assert.throws(() => validateTrace(trace, target));
  }
  for (const changed of [{ webhook: false }, { mail: "off", smtpPort: null }]) {
    assert.throws(() => validateTrace({ ...record(), ...changed }, { ...target, ...changed }));
  }
});

test("no application code runs with an invalid project or missing external guard", async () => {
  let started = false;
  await assert.rejects(withIsolation({ ...options, project: "../other" }, () => { started = true; }), /invalid isolation request/i);
  for (const change of [{ profile: "public" }, { profile: "signup", mail: "off" }, { classic: "false" }]) {
    await assert.rejects(withIsolation({ ...options, ...change }, () => { started = true; }), /invalid isolation request/i);
  }
  assert.equal(started, false);
});
