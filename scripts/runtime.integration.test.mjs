import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

// Only the explicitly disposable private VM, never the default engine or a
// developer's existing stack. Provisioner creates the empty installation,
// its TLS certificate and a fresh engine/lease; it destroys the VM on exit.
test("operatorCli: singleProcessAndBootstrap keeps one owner and the durable volume after down and up", () => {
  const root = resolve(import.meta.dirname, "..");
  const local = resolve(root, "../.local");
  const node = "/opt/refref/bin/node";
  assert.ok(process.execPath === node && process.geteuid() === 1000 && process.env.REFREF_PRIVATE_TEST_VM === "isolated");
  const installation = readFileSync(`${local}/installation`, "utf8").trim();
  assert.match(installation, /^[0-9a-f]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const permit = `/run/refref-private/${installation}/images.json`;
  const owner = `${local}/owner/owner.json`;
  for (const path of ["/run/refref-private", `/run/refref-private/${installation}`, permit]) {
    const stat = lstatSync(path);
    assert.ok(realpathSync(path) === path && stat.uid === 0 && !(stat.mode & 0o022));
  }
  const release = JSON.parse(readFileSync(permit));
  assert.ok(release.disposable === true && release.installation === installation && !existsSync(owner));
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
  assert.deepEqual(cli("status").services, []);
  run(node, ["scripts/dev.mjs", "init"]);
  assert.equal(credentials, fingerprint(`${local}/credentials.txt`));
  let first;
  for (let i = 0; i < 2; i++) {
    try {
      const stack = cli("up");
      assert.deepEqual(stack.services.map(row => row.service).sort(), ["assets", "backend", "database", "gateway"]);
      assert.ok(stack.services.every(row => row.health === "healthy"));
      assert.equal(cli("bootstrap").verifiedOwner, true);
      first ??= fingerprint(owner);
      assert.equal(cli("bootstrap").verifiedOwner, true);
      assert.equal(first, fingerprint(owner));
      const result = run("/admission/tools/pnpm", ["dev:local", "status"]);
      assert.equal(JSON.parse(result).version, release.report);
      assert.ok(cli("logs").length <= 100);
    } finally { cli("down"); }
    assert.deepEqual(cli("status").services, []);
    assert.equal(first, fingerprint(owner));
    assert.equal(credentials, fingerprint(`${local}/credentials.txt`));
  }
});
