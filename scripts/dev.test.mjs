import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  statSync,
  chmodSync,
  rmSync,
  existsSync,
  linkSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPorts, initDemo, initEnvironment, runCommand, checkBudget, approvedRunner,
  cgroupHeadroom, copyInputs, operatorState } from "./dev.mjs";
import { createHash } from "node:crypto";
import { openTestRunner } from "./private-db-fixture.mjs";
import { createServer, connect } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

test("runner image approval cannot cross a report refresh or replace the admitted PG16 image", () => {
  const postgres = "2".repeat(64), runner = "3".repeat(64);
  const bytes = Buffer.from(JSON.stringify({ images: { postgres }, issuedAt: "2026-12-01" }));
  const selection = { runner, report: createHash("sha256").update(bytes).digest("hex") };
  const images = approvedRunner(bytes, selection);
  assert.deepEqual(images, { REFREF_POSTGRES_SHA256: postgres, REFREF_RUNNER_SHA256: runner });
  assert.throws(() => approvedRunner(Buffer.concat([bytes, Buffer.from(" ")]), selection), /Unapproved/);
  assert.throws(() => approvedRunner(bytes, { ...selection, runner: "runner:latest" }), /Unapproved/);
  assert.throws(() => openTestRunner("/var/run/docker.sock", images), /test engine/);
  const previous = process.umask(0o077);
  let scope;
  try { scope = openTestRunner("/run/refref-test/unused.sock", images); }
  finally { process.umask(previous); }
  try {
    assert.throws(() => scope.compose("private"), /Invalid database profile/);
    assert.equal(statSync(scope.dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(scope.dir).sort(), ["refref_test", "refref_test_admin"]);
    for (const role of ["refref_test_admin", "refref_test"])
      assert.equal(statSync(join(scope.dir, role)).mode & 0o777, 0o444);
    for (const role of ["refref_migrator", "refref_admin", "refref_app"]) assert.equal(existsSync(join(scope.dir, role)), false);
  } finally {
    scope.close();
  }
  assert.equal(existsSync(scope.dir), false);
});

test("localSourceLoop: a conflict preserves the listener and releases only our reservations", async t => {
  const bind = async port => {
    const server = createServer(socket => socket.end("owned-by-test"));
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.listening && server.close());
    return server;
  };
  const occupied = await bind(0), released = await bind(0);
  const port = occupied.address().port, first = released.address().port;
  await new Promise(resolve => released.close(resolve));
  await assert.rejects(checkPorts([first, port]), { code: "EADDRINUSE" });
  const client = connect(port, "127.0.0.1");
  t.after(() => client.destroy());
  const [message] = await once(client, "data");
  assert.equal(message.toString(), "owned-by-test");
  await checkPorts([first]);
  const service = await bind(first);
  assert.equal(service.address().port, first);
});

const names = ["refref_admin", "refref_migrator", "refref_app", "refref_auth"];

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "refref-operator-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("demo credentials are per installation and never derived from private roles or silently replaced", t => {
  const dir = directory(t);
  initEnvironment(dir);
  const path = join(dir, "demo.env");
  initDemo(dir);
  const original = readFileSync(path, "utf8");
  const keys = original.trimEnd().split("\n").slice(1).map(line => line.split("=")[1]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(new Set(keys).size, 7);
  const privateValues = names.map(name => readFileSync(join(dir, name), "utf8").trim());
  assert.ok(keys.every(key => !privateValues.includes(key)));
  initDemo(dir);
  assert.equal(readFileSync(path, "utf8"), original);
  const other = directory(t);
  initDemo(other);
  assert.notEqual(readFileSync(join(other, "demo.env"), "utf8"), original);
  writeFileSync(path, original.replace(keys[1], keys[2]));
  assert.throws(() => initDemo(dir));
  assert.notEqual(readFileSync(path, "utf8"), original);
});
test("init keeps the original installation, credentials and independent role secrets", (t) => {
  const dir = directory(t);
  const load = (name) => readFileSync(join(dir, name), "utf8");
  initEnvironment(dir);
  const passwords = names.map(load);
  assert.equal(new Set(passwords).size, names.length);
  for (const password of passwords) assert.match(password, /^[0-9a-f]{64}\n$/);
  const all = [...names, "installation", "credentials.txt"];
  const original = all.map(load);
  for (const file of all) assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600);
  assert.match(load("credentials.txt"), /@refref\.invalid\nPASSWORD=\S{32,}\n$/);
  initEnvironment(dir);
  assert.deepEqual(all.map(load), original);
  for (const [file, mode] of [["refref_migrator", 0o640], ["refref_app", 0o644], ["credentials.txt", 0o644]]) {
    chmodSync(join(dir, file), mode);
    assert.throws(() => initEnvironment(dir), /permissions/);
    assert.deepEqual(all.map(load), original);
    chmodSync(join(dir, file), 0o600);
  }
});

test("init does not repair or adopt a partial, aliased or exposed installation", (t) => {
  const dir = directory(t);
  initEnvironment(dir);
  const app = join(dir, "refref_app");
  const login = join(dir, "credentials.txt");
  const original = readFileSync(login);
  unlinkSync(app);
  assert.throws(() => initEnvironment(dir));
  assert.equal(existsSync(app), false);
  symlinkSync(login, app);
  assert.throws(() => initEnvironment(dir));
  assert.deepEqual(readFileSync(login), original);
  unlinkSync(app);
  linkSync(join(dir, "refref_admin"), app);
  assert.throws(() => initEnvironment(dir));
  const alias = join(directory(t), "alias");
  symlinkSync(dir, alias);
  assert.throws(() => initEnvironment(alias));
  const exposed = directory(t);
  chmodSync(exposed, 0o750);
  assert.throws(() => initEnvironment(exposed));
});

test("an admitted tree stays immutable across preparation, initialization and a refused overwrite", t => {
  const parent = directory(t);
  const source = join(parent, "export"), target = join(parent, "prepared");
  mkdirSync(source);
  mkdirSync(join(source, "bin"));
  writeFileSync(join(source, "bin/tool"), "tool", { mode: 0o700 });
  writeFileSync(join(source, "other"), "private");
  const input = { "bin/tool": createHash("sha256").update("tool").digest("hex") };
  const state = operatorState(source);
  initEnvironment(state);
  initDemo(state);
  copyInputs(source, target, input);
  mkdirSync(join(target, "node_modules"));
  assert.deepEqual(readdirSync(source).sort(), ["bin", "other"]);
  assert.deepEqual(readdirSync(target).sort(), ["bin", "node_modules"]);
  assert.equal(statSync(join(target, "bin/tool")).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(target, "bin/tool"), "utf8"), "tool");
  assert.equal(existsSync(join(state, "credentials.txt")), true);
  assert.throws(() => copyInputs(source, target, input), { code: "EEXIST" });
  assert.throws(() => copyInputs(source, join(source, "prepared"), input), /outside/);
  writeFileSync(join(source, "bin/tool"), "changed");
  const damaged = join(parent, "damaged");
  assert.throws(() => copyInputs(source, damaged, input), /changed/);
  assert.equal(existsSync(damaged), false);
  assert.equal(existsSync(join(target, "node_modules")), true);
});

test("nested cgroups cap the worker even with a max leaf and a controller-less mount root", t => {
  const mount = directory(t);
  const parent = join(mount, "worker.slice"), leaf = join(parent, "job");
  const read = () => cgroupHeadroom("0::/worker.slice/job\n", mount);
  mkdirSync(leaf, { recursive: true });
  for (const [dir, max, current] of [[parent, "1000", "970"], [leaf, "max", "80"]]) {
    writeFileSync(join(dir, "memory.max"), max);
    writeFileSync(join(dir, "memory.current"), current);
  }
  assert.equal(read(), 30);
  writeFileSync(join(leaf, "memory.max"), "90");
  assert.equal(read(), 10);
  writeFileSync(join(leaf, "memory.current"), "91");
  assert.equal(read(), -1);
  assert.throws(() => cgroupHeadroom("1:cpu:/job\n", mount));
  assert.throws(() => cgroupHeadroom("0::/../other", mount));
  assert.throws(() => cgroupHeadroom("0::/missing", mount));
  unlinkSync(join(leaf, "memory.current"));
  assert.throws(read);
});

test("a launcher exiting before its watcher cannot cancel group shutdown", { timeout: 8000 }, async t => {
  const dir = directory(t);
  const path = join(dir, "ready");
  const watcher = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 6000)`;
  const launcher = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(watcher)}, process.argv[1]], {stdio:'ignore'}).unref();
    const interval = setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) clearInterval(interval) }, 10);`;
  await runCommand(process.execPath, ["-e", launcher, path]);
  const pid = Number(readFileSync(path, "utf8"));
  const running = () => {
    try {
      const s = readFileSync(`/proc/${pid}/stat`, "utf8");
      return !["Z", "X"].includes(s.slice(s.lastIndexOf(")") + 2, -1).split(" ")[0]);
    } catch (error) { if (error.code !== "ENOENT") throw error; return false; }
  };
  const deadline = Date.now() + 1000;
  while (running() && Date.now() < deadline) await delay(15);
  assert.equal(running(), false);
});
test("each operation respects both host and cgroup limits", () => {
  const MiB = 1024 ** 2;
  for (const [command, required] of [["prepare", 3072], ["build", 3072], ["testdb", 2304], ["up", 2048]]) {
    const cap = required * MiB;
    const disk = 8192 * MiB;
    assert.equal(checkBudget(command, disk, cap, cap + MiB, MiB), cap);
    assert.equal(checkBudget(command, disk, cap, Infinity, MiB), cap);
    for (const [free, ram, quota, used] of [[disk - 1, cap, cap, 0], [disk, cap - 1, cap, 0],
      [disk, cap, cap, 1], [disk, cap, NaN, 0], [disk, cap, cap, -1]]) {
      assert.throws(() => checkBudget(command, free, ram, quota, used));
    }
  }
});

test(
  "aborting a command stops its process group, including descendants",
  { timeout: 10000 },
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "refref-command-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    let groupPid;
    const failures = [];
    try {
      const grandchild = `require('node:fs').writeFileSync(process.argv[1], JSON.stringify({pid: process.pid, groupPid: Number(process.argv[2])})); setTimeout(() => {}, 5000);`;
      const child = `require('node:child_process').spawn(process.execPath, ['--max-old-space-size=32', '-e', ${JSON.stringify(grandchild)}, process.argv[1], String(process.pid)], {stdio: 'ignore'}); setTimeout(() => {}, 5000);`;
      const pending = runCommand(
        process.execPath,
        ["--max-old-space-size=32", "-e", child, ready],
        controller.signal,
      );
      const readinessDeadline = Date.now() + 3000;
      while (!existsSync(ready) && Date.now() < readinessDeadline)
        await delay(20);
      const processIds = JSON.parse(readFileSync(ready, "utf8"));
      assert.ok(
        Number.isInteger(processIds.groupPid) &&
          processIds.groupPid > 1 &&
          processIds.groupPid !== process.pid,
      );
      assert.ok(
        Number.isInteger(processIds.pid) &&
          processIds.pid > 1 &&
          processIds.pid !== process.pid,
      );
      groupPid = processIds.groupPid;
      controller.abort();
      await assert.rejects(pending, /interrupted/);
      const deadline = Date.now() + 1000;
      let state;
      do {
        try {
          const stat = readFileSync(`/proc/${processIds.pid}/stat`, "utf8");
          state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          state = "gone";
        }
        if (state === "gone" || state === "Z") break;
        await delay(20);
      } while (Date.now() < deadline);
      assert.ok(
        state === "gone" || state === "Z",
        `descendant still running (${state})`,
      );
    } catch (error) {
      failures.push(error);
    } finally {
      controller.abort();
      if (groupPid) {
        try {
          process.kill(-groupPid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") failures.push(error);
        }
      }
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, "Command assertion and cleanup failed");
    }
  },
);

test("operatorCli: usage is available without a worker, a prepared workspace or credentials", () => {
  const usage = (...args) => execFileSync(process.execPath, [join(import.meta.dirname, "dev.mjs"), ...args],
    { env: {}, encoding: "utf8" });
  const commands = usage();
  assert.equal(usage("help"), commands);
  assert.match(commands, /audit \[--prod\]/);
  assert.match(commands, /run \[--transfer\] <command\.\.\.>/);
  assert.match(commands, /bootstrap/);
  assert.doesNotMatch(commands, /--update/);
});

test("private init neither provisions nor overwrites disposable database secrets", t => {
  const dir = directory(t);
  initEnvironment(dir);
  assert.deepEqual(readdirSync(dir).sort(), [...names, "installation", "credentials.txt"].sort());
  const old = join(dir, "refref_test_admin");
  writeFileSync(old, "not a private role", { mode: 0o600 });
  initEnvironment(dir);
  assert.equal(readFileSync(old, "utf8"), "not a private role");
  assert.equal(existsSync(join(dir, "refref_test")), false);
});
