import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const profiles = {
  test: { images: ["RUNNER"], roles: ["refref_test_admin", "refref_test"] },
  private: { images: ["MIGRATE", "BACKEND", "GATEWAY", "ASSETS"], roles: ["refref_admin", "refref_migrator", "refref_app"] },
  demo: { images: ["DEMO", "DEMO_WEB"], roles: [] },
  postgres: { images: [], roles: ["refref_admin"] },
};

// Only the explicitly provisioned offline VM socket is eligible. No default
// Docker context, credentials, project .env, Compose flags or operator DSNs.
export function fixture(t, profile) {
  if (profile !== "config") assert.equal(process.env.REFREF_DB_TEST_VM, "isolated");
  const scope = openScope(profile, process.env.REFREF_DB_TEST_SOCKET, process.env);
  t.after(scope.close);
  return scope;
}

export function openTestRunner(socket, pins) {
  return openScope("test", socket, pins);
}

function openScope(profile, socket, pins) {
  const configOnly = profile === "config";
  if (!configOnly && !/^\/run\/refref-test\/[a-z0-9-]+\.sock$/.test(socket ?? ""))
    throw new Error("Dedicated test engine required");
  const { images, roles } = configOnly
    ? { images: [...profiles.private.images, ...profiles.test.images], roles: [] }
    : profiles[profile];
  const required = ["POSTGRES", ...images].map(name => `REFREF_${name}_SHA256`);
  if (!configOnly)
    for (const image of required) assert.match(pins[image] ?? "", /^[a-f0-9]{64}$/);
  const dir = mkdtempSync("/tmp/refref-pg-");
  const cleanup = [];
  function close() {
    try {
      for (const fn of cleanup) fn();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const env = {
    PATH: "/usr/bin:/bin", HOME: dir, DOCKER_CONFIG: dir,
    DOCKER_HOST: configOnly ? "unix://nonexistent" : `unix://${socket}`,
    REFREF_SECRET_DIR: dir, REFREF_INSTALLATION_ID: randomUUID(), REFREF_TEST_MARKER: randomUUID(),
    REFREF_OWNER_DIR: dir,
  };
  for (const image of required) env[image] = configOnly ? "a".repeat(64) : pins[image];
  // Compose's local file-backed secrets retain host mode, including inside
  // the mount namespace. Only the owner can traverse this transient directory.
  try {
    for (const role of roles) {
      const path = join(dir, role);
      writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
      chmodSync(path, 0o444); // umask 077; PG 70 and runner 1000 share only the mounted file.
    }
  } catch (error) {
    close();
    throw error;
  }
  const options = { cwd: root, env, encoding: "utf8", timeout: 120000, maxBuffer: 8 << 20 };
  const docker = (args, input) => spawnSync("docker", args, { ...options, input });
  const run = (args, input) => {
    const result = docker(args, input);
    assert.equal(result.status, 0, String(result.error ?? result.stderr));
    return result.stdout.trim();
  };
  function compose(name = profile) {
    if (!["test", "private"].includes(name) || (!configOnly && name !== profile)) throw new Error("Invalid database profile");
    const id = `rr-${randomUUID()}`;
    const prefix = ["compose", "--env-file", "/dev/null", "-p", id, "-f", `compose.${name}.yml`];
    if (!configOnly) cleanup.push(() => {
      for (const [kind, field, remove] of [["container", "ID", ["rm", "-fv"]], ["network", "ID", ["network", "rm"]], ["volume", "Name", ["volume", "rm"]]]) {
        const owned = run([kind, "ls", ...(kind === "container" ? ["-a", "--no-trunc"] : []), "--filter", `label=com.docker.compose.project=${id}`, "--format", `{{.${field}}}`]);
        if (owned) run([...remove, ...owned.split("\n")]);
      }
    });
    const startArgs = [...prefix, "up", "--no-build", "--pull", "never", "-d", "--wait", "--wait-timeout", "60", "database"];
    return {
      config: () => JSON.parse(run([...prefix, "--profile", "*", "config", "--format", "json"])),
      startArgs,
      start() {
        run(startArgs);
        const cid = run([...prefix, "ps", "-q", "database"]);
        assert.match(cid, /^[a-f0-9]{64}$/);
        return cid;
      },
      once: (service, ...args) => [...prefix, "run", "--rm", "--no-deps", "--pull", "never", "-T", service, ...args],
    };
  }
  return { dir, env, docker, run, compose, cleanup, close, asyncRun: (args) => promisify(execFile)("docker", args, options) };
}
