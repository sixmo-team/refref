// Local regression only. Never boot a stack in the host network namespace.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");

export async function denyOutside() {
  assert.equal(process.platform, "linux");
  assert.notEqual(process.getuid(), 0);
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"], "requires a loopback-only network namespace");
  const devices = readFileSync("/proc/net/dev", "utf8").trimEnd().split("\n").slice(2);
  assert.deepEqual(devices.map(line => line.split(":")[0].trim()), ["lo"], "an unconfigured interface is not isolation");
  assert.ok(!existsSync("/run/docker.sock") && !existsSync("/var/run/docker.sock"), "refusing a host engine");
  assert.ok(!Object.keys(process.env).some(k =>
    /^(?:PG[A-Z]|DATABASE_URL|TEST_DATABASE_URL|DOCKER_|AWS_|REFREF_(?:MAIL|SMTP|POSTBOX|RESEND|DEMO)_|RESEND_API_KEY|BETTER_AUTH_SECRET|GOOGLE_CLIENT|NODE_DEBUG|NODE_OPTIONS)/.test(k)),
    "refusing inherited service settings");
  const checkEnvironment = dir => assert.ok(!readdirSync(dir).some(name =>
    /^\.env(?:$|\.(?!(?:example|sample)$))/.test(name)), "refusing workspace environment files");
  checkEnvironment(root);
  for (const parent of ["apps", "packages"]) {
    for (const dir of readdirSync(join(root, parent), { withFileTypes: true })) {
      if (dir.isDirectory()) checkEnvironment(join(root, parent, dir.name));
    }
  }
  for (const host of ["192.0.2.1", "2001:db8::1"]) {
    const socket = createConnection({ host, port: 443, signal: AbortSignal.timeout(2000) });
    try { await assert.rejects(once(socket, "connect"), { code: "ENETUNREACH" }); }
    finally { socket.destroy(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await denyOutside();
  const env = {
    HOME: process.env.HOME, PATH: process.env.PATH, CI: "true", LC_ALL: "C.UTF-8",
    REFREF_BROWSER: process.env.REFREF_BROWSER, REFREF_PG_BIN: process.env.REFREF_PG_BIN,
    REFREF_PG_LIB: process.env.REFREF_PG_LIB, npm_config_offline: "true", DO_NOT_TRACK: "1",
    NEXT_TELEMETRY_DISABLED: "1", TURBO_TELEMETRY_DISABLED: "1",
    VITE_REFREF_API_ENDPOINT: "http://localhost:3001", VITE_API_URL: "http://localhost:3001",
    VITE_ASSETS_URL: "http://localhost:3005",
  };
  const json = process.argv[2] === "--jsonl";
  assert.equal(process.argv.length, json ? 3 : 2, "Expected loopback.mjs [--jsonl]");
  const run = (binary, ...args) => execFileSync(binary, args, {
    cwd: root, env, stdio: json && binary !== process.execPath ? ["ignore", 2, 2] : "inherit",
  });
  run("pnpm", "install", "--ignore-scripts", "--frozen-lockfile", "--offline");
  const build = (script, names) => run("pnpm", "--workspace-concurrency=2",
    ...names.map(name => `--filter=@refref/${name}`), "run", script);
  build("build", ["core...", "api...", "refer...", "webapp...", "auth-app...", "better-auth..."]);
  run("pnpm", "--filter=@refrefhq/better-auth", "run", "build");
  // Next ignores a workspace containing HOME. An offline pnpm store can be
  // inside the checkout, but the build must still resolve workspace packages.
  run("env", "HOME=/tmp", "pnpm", "--filter=@refref/acme", "run", "build");
  // Assets builds both producers itself, then verifies their release bytes.
  build("build:release", ["assets"]);
  const reporters = json ? ["--test-reporter=spec", "--test-reporter-destination=stderr",
    "--test-reporter=./scripts/local-parity.mjs", "--test-reporter-destination=stdout"] : [];
  run(process.execPath, "--test", "--test-concurrency=1", ...reporters, "scripts/sdk-consumer.test.mjs",
    "scripts/attribution-consumer.test.mjs", "packages/widget/test/consumer.node.mjs",
    "packages/widget/src/classic/installation.node.mjs", "scripts/loopback.integration.test.mjs");
}
