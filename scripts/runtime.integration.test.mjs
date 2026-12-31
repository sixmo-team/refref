import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, watch } from "node:fs";
import { resolve } from "node:path";

function authorizeTestEngine(installation, bytes, engine, marker) {
  const release = JSON.parse(bytes);
  assert.ok(release.installation === installation && !release.disposable &&
    (release.profile === undefined || release.profile === "private"));
  assert.match(release.lease, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(marker, {
    disposable: true, installation, lease: release.lease,
    imagesSha256: createHash("sha256").update(bytes).digest("hex"),
    socket: `${engine.dev}:${engine.ino}`,
  });
  return release;
}

test("testEngine: private images do not authorize a disposable run on another socket or lease", () => {
  const installation = "synthetic";
  const lease = "1482a0a9-9b1a-4879-a380-6c8a59642165";
  const bytes = JSON.stringify({ installation, lease, profile: "private" });
  const marker = { disposable: true, installation, lease, socket: "1:23",
    imagesSha256: createHash("sha256").update(bytes).digest("hex") };
  const engine = { dev: 1n, ino: 23n };
  assert.equal(authorizeTestEngine(installation, bytes, engine, marker).lease, lease);
  for (const change of [{ disposable: false }, { lease: installation }, { socket: "1:24" }, { imagesSha256: "" }])
    assert.throws(() => authorizeTestEngine(installation, bytes, engine, { ...marker, ...change }));
  for (const change of [{ disposable: true }, { profile: "signup" }]) {
    const fixture = JSON.stringify({ ...JSON.parse(bytes), ...change });
    assert.throws(() => authorizeTestEngine(installation, fixture, engine,
      { ...marker, imagesSha256: createHash("sha256").update(fixture).digest("hex") }));
  }
});

// Only the explicitly disposable private VM, never the default engine or a
// developer's existing stack. Provisioner creates the empty installation,
// its TLS certificate and a fresh engine/lease; it destroys the VM on exit.
test("operatorCli: singleProcessAndBootstrap keeps one owner and the durable volume after down and up", async () => {
  const root = resolve(import.meta.dirname, "..");
  const local = resolve(root, "../.local");
  const node = "/opt/refref/bin/node";
  assert.ok(process.execPath === node && process.geteuid() === 1000 && process.env.REFREF_PRIVATE_TEST_VM === "isolated");
  const installation = readFileSync(`${local}/installation`, "utf8").trim();
  assert.match(installation, /^[0-9a-f]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const base = `/run/refref-private/${installation}`;
  const permit = `${base}/images.json`, marker = `${base}/test-engine.json`;
  const owner = `${local}/owner/owner.json`;
  for (const path of ["/run/refref-private", base, permit, marker]) {
    const stat = lstatSync(path);
    assert.ok(realpathSync(path) === path && stat.uid === 0 && !(stat.mode & 0o022));
    assert.ok(path === permit || path === marker ? stat.isFile() : stat.isDirectory());
  }
  const engine = lstatSync(`${base}/engine.sock`, { bigint: true });
  assert.ok(engine.isSocket() && engine.uid === 0n && !(engine.mode & 0o002n) && !existsSync(owner));
  const release = authorizeTestEngine(installation, readFileSync(permit), engine, JSON.parse(readFileSync(marker)));
  const env = { PATH: "/opt/refref/bin:/admission/tools:/usr/bin:/bin", HOME: "/nonexistent", COREPACK_ENABLE_NETWORK: "0",
    NPM_CONFIG_OFFLINE: "true", NPM_CONFIG_USERCONFIG: "/dev/null", COMPOSE_FILE: "/nonexistent", DOCKER_HOST: "unix://nonexistent" };
  const fingerprint = file => createHash("sha256").update(readFileSync(file)).digest("hex");
  const credentials = fingerprint(`${local}/credentials.txt`);
  function run(binary, args) {
    const out = execFileSync(binary, args, { env, cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 600_000 });
    assert.ok(!out.includes(readFileSync(`${local}/refref_auth`, "utf8").trim()));
    return out.trimEnd().split("\n").at(-1);
  }
  const cli = command => JSON.parse(run(node, ["scripts/dev.mjs", command]));
  const operator = { env: { ...env, DATABASE_URL: "not-an-authorized-dsn", BETTER_AUTH_TELEMETRY: "true" },
    cwd: root, timeout: 600_000 };
  const bootstrap = () => new Promise((resolve, reject) => {
    execFile(node, ["scripts/dev.mjs", "bootstrap"], operator, (error, stdout, stderr) => {
      if (error) {
        if (error.code === 1 && /Private operation refused/.test(stderr)) return resolve(false);
        return reject(new Error("Unexpected bootstrap failure"));
      }
      try { resolve(JSON.parse(stdout.trimEnd().split("\n").at(-1)).verifiedOwner); }
      catch { reject(new Error("Malformed bootstrap result")); }
    });
  });
  assert.deepEqual(cli("status").services, []);
  run(node, ["scripts/dev.mjs", "init"]);
  assert.equal(credentials, fingerprint(`${local}/credentials.txt`));
  let first;
  for (let i = 0; i < 2; i++) {
    try {
      const stack = cli("up");
      assert.deepEqual(stack.services.map(row => row.service).sort(), ["assets", "backend", "database", "gateway"]);
      assert.ok(stack.services.every(row => row.health === "healthy"));
      if (i === 0) {
        const results = await Promise.all([bootstrap(), bootstrap()]);
        assert.ok(results.includes(true));
        assert.equal(lstatSync(owner).mode & 0o777, 0o600);
      } else assert.equal(cli("bootstrap").verifiedOwner, true);
      first ??= fingerprint(owner);
      assert.equal(cli("bootstrap").verifiedOwner, true);
      assert.equal(first, fingerprint(owner));
      assert.equal(cli("status").version, release.report);
      assert.ok(cli("logs").length <= 100);
      if (i === 0) {
        const active = `${local}/active.json`;
        const original = fingerprint(active);
        assert.throws(() => run(node, ["scripts/dev.mjs", "up", "--update"]), { status: 1 });
        await interruptBuild(node, local, operator);
        assert.equal(fingerprint(active), original);
        assert.equal(fingerprint(owner), first);
        assert.equal(cli("up").version, release.report);
      }
      if (i === 1) {
        chmodSync(`${local}/refref_migrator`, 0o000);
        assert.throws(() => cli("up"), { status: 1 });
        assert.equal(cli("status").version, release.report);
      }
    } finally {
      try { assert.equal(cli("down").stopped, true); }
      finally { if (i === 1) chmodSync(`${local}/refref_migrator`, 0o600); }
    }
    assert.deepEqual(cli("status").services, []);
    assert.equal(first, fingerprint(owner));
    assert.equal(credentials, fingerprint(`${local}/credentials.txt`));
  }
});

// Requires the VM's admitted BuildKit socket as well as its disposable engine.
// Interrupt only our CLI, after BuildKit has written the first target.
async function interruptBuild(node, local, options) {
  const candidates = () => readdirSync(local).filter(name => name.startsWith("candidate-")).sort();
  const previous = candidates();
  const neighbor = spawn(node, ["-e", "setInterval(() => {}, 60000)"], { ...options, stdio: "ignore" });
  const neighborDone = new Promise(resolve => neighbor.once("close", resolve));
  let interrupted = false;
  const observer = watch(local, { recursive: true }, (_, path) => {
    if (!interrupted && /^candidate-[^/]+\/migrate\.json$/.test(path) && !previous.includes(path.split("/")[0]))
      interrupted = build.kill("SIGINT");
  });
  const build = spawn(node, ["scripts/dev.mjs", "build"], { ...options, stdio: "ignore" });
  try {
    const status = await new Promise((resolve, reject) => {
      build.once("error", reject);
      build.once("close", resolve);
    });
    assert.ok(interrupted, "No active candidate build was observed");
    assert.equal(status, 1);
    assert.deepEqual(candidates(), previous);
    assert.equal(neighbor.exitCode, null);
    assert.equal(neighbor.signalCode, null);
    assert.ok(neighbor.kill(0));
  } finally {
    observer.close();
    neighbor.kill("SIGTERM");
    await neighborDone;
  }
}
