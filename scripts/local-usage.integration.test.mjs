import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { diagnosticsFrame, localDiagnostics } from "../apps/core/src/local-diagnostics.ts";
import { parsePeriod, usageRows } from "./local-usage.mjs";

const installation = "5afa0d1b-b7da-400c-b998-8446bdd085a3";
const workspace = "ws_0123456789abc";
const other = "ws_123456789abcd";
const day = 86_400_000;
const period = { from: "2026-03-07", to: "2026-03-10" };
async function temporary(t) {
  const directory = await mkdtemp(join(import.meta.dirname, ".usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, installation };
}
async function report(config, snapshot = []) {
  return Array.fromAsync(usageRows({ ...period, ...config }, snapshot));
}

for (const tz of ["America/Los_Angeles", "Asia/Tokyo"]) {
  test(`localNotPosthog: independent UTC transitions and surviving sessions (${tz})`, async t => {
    const saved = process.env.TZ;
    process.env.TZ = tz;
    t.after(() => { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; });
    const config = await temporary(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-07T23:59:59.999Z") });
    const sink = localDiagnostics(config, assert.fail);
    sink.record({ type: "user_sign_up" });
    t.mock.timers.tick(1);
    sink.record({ type: "user_sign_up" });
    sink.record({ type: "user_sign_up" });
    sink.record({ type: "session_created" });
    sink.record({ type: "session_created" });
    sink.record({ type: "workspace_changed", workspace });
    sink.record({ type: "client_error", code: "exception", workspace, stack: "private@example.test" });
    sink.record({ type: "workspace_changed", workspace: other });
    sink.record({ type: "client_error", code: "rejection", workspace: other });
    sink.record({ type: "sign_out" });
    t.mock.timers.tick(day);
    sink.record({ type: "client_error", code: "exception" });
    await sink.close();
    // The creation snapshot includes imported/bootstrap accounts and excludes deleted sessions.
    const snapshot = [{ day: "2026-03-08", accountsCreated: 4, currentSessionsCreated: 1, activeUsersWithSession: 1 }];
    const [before, full, after] = await report(config, snapshot);
    assert.equal(before.registrations, null);
    assert.equal(before.complete, false);
    assert.equal(before.sessionsCreated, null);
    assert.equal(before.clientErrorsByCode, null);
    assert.deepEqual(full, { ...snapshot[0], complete: true, registrations: 2, sessionsCreated: 2,
      signOuts: 1, workspaceChanges: 2, clientErrorsByCode: { exception: 1, rejection: 1 } });
    assert.equal(after.complete, false);
    assert.deepEqual(after.clientErrorsByCode, { exception: 1 });
    const different = await report({ ...config, installation: "93b326b0-6c6d-46c7-b34d-2f4ac610e251" });
    assert.ok(different.every(row => !row.complete && row.registrations === null && row.clientErrorsByCode === null));
    const scoped = await report({ ...config, workspace }, snapshot);
    assert.deepEqual(scoped[1], { day: "2026-03-08", complete: true, workspaceChanges: 1,
      clientErrorsByCode: { exception: 1 } });
    assert.equal(scoped[2].clientErrorsByCode, null);
    const files = await readdir(config.directory);
    for (const name of files) {
      const path = join(config.directory, name);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.doesNotMatch(await readFile(path, "utf8"), /private|stack|@/);
    }
    const path = join(config.directory, files.find(name => name.endsWith("08.jsonl")));
    await writeFile(path, "");
    const truncated = (await report(config))[1];
    assert.equal(truncated.complete, false);
    assert.equal(truncated.registrations, null);
    await writeFile(path, '{"type":"client_error","code":"private@example.test"}\n');
    await assert.rejects(report(config), /Invalid diagnostic/);
  });
}

test("localNotPosthog: idle complete days, missing days and retention are distinct", async t => {
  const config = await temporary(t);
  const empty = await report(config);
  assert.ok(empty.every(row => row.complete === false && row.registrations === null));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-03-07T23:59:59.000Z") });
  const sink = localDiagnostics(config, assert.fail);
  sink.record({ type: "user_sign_up" });
  t.mock.timers.tick(1000);
  t.mock.timers.tick(day);
  await sink.close();
  const [expired, idle] = await report(config);
  assert.equal(expired.registrations, null);
  assert.equal(idle.complete, true);
  assert.equal(idle.registrations, 0);
  assert.deepEqual(idle.clientErrorsByCode, {});
});

test("localNotPosthog: protected journal refuses unsafe storage without interrupting auth", async t => {
  const config = await temporary(t);
  const target = join(config.directory, "untouched");
  await writeFile(target, "private", { mode: 0o600 });
  const today = new Date().toISOString().slice(0, 10);
  const path = join(config.directory, `${installation}-${today}.jsonl`);
  await symlink(target, path);
  let failures = 0;
  const broken = localDiagnostics(config, () => { failures++; });
  broken.record({ type: "user_sign_up" });
  await broken.close();
  assert.ok(failures > 0);
  assert.equal(await readFile(target, "utf8"), "private");
  await chmod(config.directory, 0o500);
  try { await assert.rejects(report(config), /Unsafe diagnostic/); }
  finally { await chmod(config.directory, 0o700); }
});

test("localNotPosthog: Core accepts one fixed code only from the actual Console parent", () => {
  const parent = {}, origin = "https://app.example.test";
  const messages = new EventTarget();
  const requests = [];
  runInNewContext(diagnosticsFrame(origin), {
    parent, addEventListener: messages.addEventListener.bind(messages),
    removeEventListener: messages.removeEventListener.bind(messages),
    fetch(url, options) { requests.push(new Request(new URL(url, "https://core.example.test"), options)); return new Promise(() => {}); },
  });
  const send = (data, source = parent, site = origin) => {
    messages.dispatchEvent(Object.assign(new Event("message"), { origin: site, source, data }));
  };
  send("exception", parent, "https://other.example.test");
  send("exception", {});
  send({ code: "exception", user: "private" });
  send("private");
  assert.equal(requests.length, 0);
  send("rejection");
  send("exception");
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, "https://core.example.test/apps/v1/local-diagnostics");
  assert.equal(request.mode, "same-origin");
  assert.equal(request.credentials, "same-origin");
  assert.equal(request.redirect, "error");
  return request.json().then(data => assert.deepEqual(data, { code: "rejection" }));
});

test("localNotPosthog: CLI refuses ambient database targets before reading a secret", () => {
  const result = spawnSync(process.execPath, ["scripts/local-usage.mjs", "--from", period.from, "--to", period.to],
    { cwd: join(import.meta.dirname, ".."), encoding: "utf8", env: { REFREF_INSTALLATION_ID: installation, PGHOST: "foreign.invalid" } });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Local usage unavailable/);
  assert.doesNotMatch(result.stderr, /foreign|secrets/);
});

test("localNotPosthog: operator must select a bounded real UTC interval and a single Workspace", () => {
  assert.deepEqual(parsePeriod(["--from", period.from, "--to", period.to, "--workspace", workspace]), { ...period, workspace });
  for (const args of [["--from", "2026-02-29", "--to", period.to], ["--to", period.to],
    ["--from", period.to, "--to", period.from], ["--from", "2000-01-01", "--to", period.to],
    ["--from", period.from, "--to", period.to, "--workspace", "../private"],
    ["--from", period.from, "--to", period.to, "--workspace", ""],
    ["--from", period.from, "--to", period.to, "--workspace", workspace, "--workspace", other]])
    assert.throws(() => parsePeriod(args));
});
