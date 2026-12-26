import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const images = [
  "REFREF_POSTGRES_SHA256", "REFREF_MIGRATE_SHA256", "REFREF_RUNNER_SHA256",
  "REFREF_BACKEND_SHA256", "REFREF_GATEWAY_SHA256", "REFREF_ASSETS_SHA256",
];

// Only the explicitly provisioned offline VM socket is eligible. No default
// Docker context, credentials, project .env, Compose flags or operator DSNs.
export function fixture(t, configOnly = false) {
  const dir = mkdtempSync("/tmp/refref-pg-");
  const cleanup = [];
  t.after(() => {
    try {
      for (const fn of cleanup) fn();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const socket = process.env.REFREF_DB_TEST_SOCKET;
  if (!configOnly) {
    assert.equal(process.env.REFREF_DB_TEST_VM, "isolated");
    assert.match(socket ?? "", /^\/run\/refref-test\/[a-z0-9-]+\.sock$/);
  }
  const env = {
    PATH: "/usr/bin:/bin", HOME: dir, DOCKER_CONFIG: dir,
    DOCKER_HOST: configOnly ? "unix://nonexistent" : `unix://${socket}`,
    REFREF_SECRET_DIR: dir, REFREF_INSTALLATION_ID: randomUUID(), REFREF_TEST_MARKER: randomUUID(),
    REFREF_OWNER_DIR: dir,
  };
  for (const image of images) {
    const digest = configOnly ? "a".repeat(64) : process.env[image];
    assert.match(digest ?? "", /^[a-f0-9]{64}$/);
    env[image] = digest;
  }
  // Compose's local file-backed secrets retain host mode, including inside
  // the mount namespace. Only the owner can traverse this transient directory.
  for (const role of ["refref_admin", "refref_migrator", "refref_app", "refref_test_admin", "refref_test"]) {
    writeFileSync(join(dir, role), randomBytes(32).toString("hex"), { mode: 0o444, flag: "wx" });
  }
  const options = { cwd: root, env, encoding: "utf8", timeout: 120000, maxBuffer: 8 << 20 };
  const docker = (args, input) => spawnSync("docker", args, { ...options, input });
  const run = (args, input) => {
    const result = docker(args, input);
    assert.equal(result.status, 0, String(result.error ?? result.stderr));
    return result.stdout.trim();
  };
  function compose(profile) {
    const id = `rr-${randomUUID()}`;
    const prefix = ["compose", "--env-file", "/dev/null", "-p", id, "-f", `compose.${profile}.yml`];
    if (!configOnly) cleanup.push(() => {
      for (const [kind, field, remove] of [["container", "ID", ["rm", "-fv"]], ["network", "ID", ["network", "rm"]], ["volume", "Name", ["volume", "rm"]]]) {
        const owned = run([kind, "ls", ...(kind === "container" ? ["-a", "--no-trunc"] : []), "--filter", `label=com.docker.compose.project=${id}`, "--format", `{{.${field}}}`]);
        if (owned) run([...remove, ...owned.split("\n")]);
      }
    });
    return {
      config: () => JSON.parse(run([...prefix, "config", "--format", "json"])),
      start() {
        run([...prefix, "up", "--no-build", "--pull", "never", "-d", "--wait", "database"]);
        const cid = run([...prefix, "ps", "-q", "database"]);
        assert.match(cid, /^[a-f0-9]{64}$/);
        return cid;
      },
      once: (service, ...args) => [...prefix, "run", "--rm", "--no-deps", "--pull", "never", "-T", service, ...args],
    };
  }
  return { dir, env, docker, run, compose, cleanup, asyncRun: (args) => promisify(execFile)("docker", args, options) };
}
