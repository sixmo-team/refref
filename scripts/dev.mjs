import { createHash, randomBytes, randomUUID } from "node:crypto";
import { openTestRunner } from "./private-db-fixture.mjs";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, statfsSync, writeFileSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
export { classicOrigins } from "../apps/core/scripts/public-profile.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const local = join(root, ".local");
const passwords = ["refref_admin", "refref_migrator", "refref_app", "refref_auth", "refref_test_admin", "refref_test"];

function secret(file, pattern, maxBytes = 512) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.geteuid() || (info.mode & 0o7777) !== 0o600 ||
        info.nlink !== 1 || info.size > maxBytes) throw new Error("Unsafe secret-file permissions");
    const value = readFileSync(fd, "utf8");
    if (!pattern.test(value)) throw new Error("Invalid private installation record");
    return value;
  } finally {
    closeSync(fd);
  }
}

function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o7777) !== 0o700 ||
      realpathSync(directory) !== resolve(directory)) throw new Error("Unsafe local directory permissions");
}

// Only the opt-in demo gets credentials in an env file. Private role
// passwords stay in separate files, never passed in Compose environment.
export function initDemo(directory = local) {
  privateDirectory(directory);
  const path = join(directory, "demo.env");
  const names = ["ADMIN", "MIGRATOR", "DB", "AUTH_SECRET", "PASSWORD", "API_KEY", "CLIENT_SECRET"];
  if (!readdirSync(directory).includes("demo.env")) {
    const rows = names.map(name => `REFREF_DEMO_${name}=${randomBytes(32).toString("hex")}`);
    writeFileSync(path, `REFREF_DEMO_ID=${randomUUID()}\n${rows.join("\n")}\n`, { flag: "wx", mode: 0o600, flush: true });
  }
  const pattern = names.map(name => `REFREF_DEMO_${name}=[0-9a-f]{64}\\n`).join("");
  const contents = secret(path, new RegExp(`^REFREF_DEMO_ID=[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\n${pattern}$`), 1024);
  const keys = contents.trimEnd().split("\n").slice(1).map(row => row.split("=")[1]);
  if (new Set(keys).size !== names.length) throw new Error("Shared demo credential");
}

/** Never regenerate any part of an existing installation. */
export function initEnvironment(directory = local) {
  privateDirectory(directory);
  const path = name => join(directory, name);
  if (readdirSync(directory).every(name => name === "demo.env")) {
    const create = (name, value) => writeFileSync(path(name), value + "\n", { mode: 0o600, flag: "wx", flush: true });
    create("installation", randomUUID());
    for (const role of passwords) create(role, randomBytes(32).toString("hex"));
    create("credentials.txt", `EMAIL=dev-${randomUUID()}@refref.invalid\nPASSWORD=${randomBytes(32).toString("hex")}`);
  }
  secret(path("installation"), /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\n$/);
  const distinct = new Set(passwords.map(role => secret(path(role), /^[0-9a-f]{64}\n$/)));
  const credential = secret(path("credentials.txt"), /^EMAIL=dev-[0-9a-f-]{36}@refref\.invalid\nPASSWORD=[0-9a-f]{64}\n$/);
  distinct.add(credential.split("PASSWORD=")[1]);
  if (distinct.size !== passwords.length + 1) throw new Error("Shared credentials are not allowed");
}

export function checkBudget(command, freeBytes, available, maximum, current) {
  const required = { prepare: 3072, build: 3072, testdb: 2304, run: 2304, up: 2048 }[command];
  const ram = Math.min(available, maximum - current);
  if (!Number.isInteger(required) || !Number.isSafeInteger(freeBytes) || freeBytes < 8 * 1024 ** 3 ||
      !Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(ram) || ram < required * 1024 ** 2) {
    throw new Error("Insufficient space or memory for the isolated operation");
  }
  return ram;
}

function headroom(command) {
  const disk = statfsSync(root);
  const available = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
  const max = readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
  const current = Number(readFileSync("/sys/fs/cgroup/memory.current", "utf8"));
  checkBudget(command, disk.bavail * disk.bsize, Number(available?.[1]) * 1024,
    max === "max" ? Infinity : Number(max), current);
}

/** Abort the whole private process group, not just a CLI that may have plugin children. */
export function runCommand(binary, args, signal, env = { PATH: "/usr/bin:/bin" }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Command interrupted"));
    const child = spawn(binary, args, {
      cwd: root,
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
      env,
    });
    let forceTimer;
    const kill = (name) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, name);
      } catch (error) {
        if (error.code !== "ESRCH") reject(error);
      }
    };
    const abort = () => {
      kill("SIGTERM");
      forceTimer = setTimeout(() => kill("SIGKILL"), 2000);
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(forceTimer);
      reject(error);
    });
    child.once("close", (code, stoppedBy) => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(forceTimer);
      if (signal?.aborted) {
        kill("SIGKILL");
        reject(new Error("Command interrupted"));
      } else if (code !== 0)
        reject(new Error(`${binary} failed (${code ?? stoppedBy})`));
      else resolve();
    });
  });
}

// Called on a clean export in the isolated worker. The external controller
// verifies the same immutable export before giving it to that worker.
// Probe by binding, never by connecting to (or stopping) somebody else's
// listener. The real services still use strict ports if another process wins.
export async function checkPorts(ports = [3000, 3001, 3002, 3004, 3005, 3006]) {
  const held = [];
  try {
    for (const port of ports) {
      const server = createServer(socket => socket.destroy());
      server.listen({ host: "127.0.0.1", port, exclusive: true });
      await once(server, "listening");
      held.push(server);
    }
  } finally {
    await Promise.all(held.map(server => new Promise(resolve => server.close(resolve))));
  }
}
// A test VM grants access to a specific local daemon and its independently
// selected runner. A new approval invalidates any older runner selection.
export function approvedRunner(reportBytes, images) {
  const approved = JSON.parse(reportBytes);
  if (images.report !== createHash("sha256").update(reportBytes).digest("hex") ||
      typeof images.runner !== "string" || !/^[0-9a-f]{64}$/.test(images.runner) ||
      typeof approved.images.postgres !== "string" || !/^[0-9a-f]{64}$/.test(approved.images.postgres))
    throw new Error("Unapproved test images");
  return { REFREF_POSTGRES_SHA256: approved.images.postgres, REFREF_RUNNER_SHA256: images.runner };
}

async function runTests(command, args, signal) {
  const socket = process.env.REFREF_DB_TEST_SOCKET;
  if (process.env.REFREF_DB_TEST_VM !== "isolated" || !/^\/run\/refref-test\/[a-z0-9-]+\.sock$/.test(socket ?? ""))
    throw new Error("Dedicated test engine required");
  const pins = `${socket}.images.json`;
  for (const [file, kind] of [["/run/refref-test", "isDirectory"], [socket, "isSocket"], [pins, "isFile"]]) {
    const stat = lstatSync(file);
    if (!stat[kind]() || stat.uid !== 0 || (stat.mode & (file === socket ? 0o002 : 0o022)) ||
        realpathSync(file) !== file) throw new Error("Untrusted test worker");
  }
  const images = approvedRunner(readFileSync("/admission/report.json"), JSON.parse(readFileSync(pins, "utf8")));
  const scope = openTestRunner(socket, images);
  try {
    const project = scope.compose("test");
    await runCommand("/usr/bin/docker", project.startArgs, signal, scope.env);
    const test = command === "run" ? args : ["pnpm", "-F", "@refref/coredb", "test:db", "test/schema.integration.test.ts"];
    await runCommand("/usr/bin/docker", project.once("runner", ...test), signal, scope.env);
  } finally {
    scope.close();
  }
}
async function main([command, ...args]) {
  if (command === "init-demo" && args.length === 0) {
    initDemo();
    console.log("Demo credentials ready in .local/demo.env");
    return;
  }
  if (command === "check-ports" && !args.length) {
    try { await checkPorts(); }
    catch (error) {
      if (error.code === "EADDRINUSE") console.error(`Local port ${error.port} is in use. No services started.`);
      throw error;
    }
    return;
  }
  if (command === "init" && args.length === 0) {
    initEnvironment();
    console.log("Private configuration ready; credentials in .local/credentials.txt");
    return;
  }
  const prod = command === "audit" && args.length === 1 && args[0] === "--prod";
  if (command === "run" ? !args[0] || args[0].startsWith("-")
    : !["prepare", "audit", "testdb"].includes(command) || (args.length && !prod))
    throw new Error("Expected a supported operation; run needs an executable");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const env = {
      PATH: "/opt/refref/bin:/usr/bin:/bin", HOME: "/tmp", CI: "true",
      NEXT_TELEMETRY_DISABLED: "1", TURBO_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1",
      COREPACK_ENABLE_NETWORK: "0", NPM_CONFIG_USERCONFIG: "/dev/null",
    };
    const verifier = ["/opt/refref/scripts/supply.mjs"];
    if (command === "audit") verifier.push(prod ? "--prod" : "--all");
    await runCommand("/opt/refref/bin/node", verifier, controller.signal, env);
    if (command === "audit") return;
    headroom(command);
    if (process.geteuid() === 0 || Object.values(networkInterfaces()).flat().some(address => !address.internal))
      throw new Error("Operation requires an unprivileged worker without a network adapter");
    if (command === "testdb" || command === "run") return await runTests(command, args, controller.signal);
    await runCommand("/admission/tools/pnpm", ["install", "--frozen-lockfile", "--offline",
      "--ignore-scripts", "--store-dir=/admission/store", "--config.manage-package-manager-versions=false"],
      controller.signal, env);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    console.error("Private operation refused or failed. Check admission, isolation and local file permissions.");
    process.exitCode = 1;
  });
}
