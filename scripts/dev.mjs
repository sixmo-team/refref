import { hash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statfsSync, writeFileSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
export const operatorState = source => resolve(source, "..", ".local");
const local = operatorState(root);
const passwords = ["refref_admin", "refref_migrator", "refref_app", "refref_auth"];

export function secret(file, pattern, maxBytes = 512) {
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

export function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o7777) !== 0o700 ||
      realpathSync(directory) !== resolve(directory)) throw new Error("Unsafe local directory permissions");
  return directory;
}

// Worker-owned files and directories must not be writable by the operator.
// Only sockets permit group writes so the unprivileged client can connect.
export function trusted(path, kind = "isFile") {
  const stat = lstatSync(path);
  if (!stat[kind]() || stat.uid !== 0 || (stat.mode & (kind === "isSocket" ? 0o002 : 0o022)) ||
      realpathSync(path) !== path) throw new Error("Private worker or installation mismatch");
  return path;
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
  installationId(directory);
  privateCredentials(directory);
}

export function installationId(directory) {
  return secret(join(directory, "installation"), /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\n$/).trimEnd();
}

export function privateCredentials(directory) {
  const roles = Object.fromEntries(passwords.map(role => [role, secret(join(directory, role), /^[0-9a-f]{64}\n$/)]));
  const owner = secret(join(directory, "credentials.txt"), /^EMAIL=dev-[0-9a-f-]{36}@refref\.invalid\nPASSWORD=[0-9a-f]{64}\n$/);
  if (new Set([...Object.values(roles), owner.split("PASSWORD=")[1]]).size !== passwords.length + 1)
    throw new Error("Shared credentials are not allowed");
  return { ...roles, refref_owner: owner };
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

// cgroup v2 may expose an unlimited leaf inside a memory-capped slice.
// A real hierarchy root need not have memory.max at all.
export function cgroupHeadroom(membership, mount = "/sys/fs/cgroup") {
  const path = /^0::(\/[^\n]*)$/m.exec(membership)?.[1];
  if (!path || path.split("/").includes("..")) throw new Error("Missing visible cgroup v2");
  let free = Infinity;
  for (let dir = join(mount, path); ; dir = dirname(dir)) {
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid cgroup");
    const limit = join(dir, "memory.max");
    if (existsSync(limit)) {
      const cap = readFileSync(limit, "utf8").trim();
      const used = readFileSync(join(dir, "memory.current"), "utf8").trim();
      if (!/^(?:max|\d+)$/.test(cap) || !/^\d+$/.test(used)) throw new Error("Unknown cgroup memory");
      if (cap !== "max") free = Math.min(free, Number(cap) - Number(used));
    }
    if (dir === mount) return free;
  }
}

function headroom(command, directory = local) {
  const disk = statfsSync(directory);
  const available = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
  checkBudget(command, disk.bavail * disk.bsize, Number(available?.[1]) * 1024,
    cgroupHeadroom(readFileSync("/proc/self/cgroup", "utf8")), 0);
}

// Only signal the detached group we just created. Its launcher can exit
// while a watcher in this same group is still alive.
export async function terminateGroup(child) {
  if (!child.pid) return;
  const send = signal => {
    try { return process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== "ESRCH") throw error; return false; }
  };
  if (!send("SIGTERM")) return;
  const end = Date.now() + 2000;
  while (send(0)) {
    if (Date.now() >= end) { send("SIGKILL"); return; }
    await delay(50);
  }
}

export async function runCommand(binary, args, signal, env = { PATH: "/usr/bin:/bin" }, cwd = root, quiet = false) {
  if (signal?.aborted) throw new Error("Command interrupted");
  const child = spawn(binary, args, { cwd, env, detached: true, stdio: quiet ? "ignore" : ["ignore", "inherit", "inherit"] });
  let stopping;
  const stop = () => stopping ??= terminateGroup(child);
  signal?.addEventListener("abort", stop, { once: true });
  let result;
  try { result = await once(child, "close"); }
  finally {
    signal?.removeEventListener("abort", stop);
    await stop();
  }
  if (signal?.aborted) throw new Error("Command interrupted");
  if (result[0] !== 0) throw new Error(`${binary} failed (${result[0] ?? result[1]})`);
}

// The signed source and the mounted store remain immutable. Neither operator
// state nor a previous install is an input to a later admission.
export function copyInputs(source, target, inputs) {
  const parent = dirname(target);
  if (realpathSync(parent) !== parent || !relative(source, target).startsWith(`..${sep}`))
    throw new Error("The writable copy must be outside the export");
  mkdirSync(target, { mode: 0o700 });
  try {
    for (const [name, expected] of Object.entries(inputs)) {
      const path = join(source, name), dest = join(target, name);
      if (relative(target, dest) !== name || !dest.startsWith(`${target}/`) || !lstatSync(path).isFile())
        throw new Error("Unsafe input path");
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyFileSync(path, dest, constants.COPYFILE_EXCL);
      chmodSync(dest, (lstatSync(path).mode & 0o100) | 0o600);
      if (hash("sha256", readFileSync(dest)) !== expected)
        throw new Error("Input changed after admission");
    }
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

function cleanEnv(home) {
  return {
    PATH: "/opt/refref/bin:/usr/bin:/bin", HOME: home, CI: "true",
    NEXT_TELEMETRY_DISABLED: "1", TURBO_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1",
    COREPACK_ENABLE_NETWORK: "0", NPM_CONFIG_USERCONFIG: "/dev/null", NPM_CONFIG_OFFLINE: "true",
  };
}

function isolatedWorker() {
  if (process.geteuid() === 0 || Object.values(networkInterfaces()).flat().some(address => !address.internal))
    throw new Error("Operation requires an unprivileged worker without a network adapter");
}

export async function prepareWorkspace(target, signal) {
  isolatedWorker();
  headroom("prepare", dirname(target));
  await runCommand("/opt/refref/bin/node", ["/opt/refref/scripts/supply.mjs"], signal, cleanEnv("/tmp"));
  const { inputs } = JSON.parse(readFileSync("/admission/report.json", "utf8"));
  copyInputs(root, target, inputs);
  const home = mkdtempSync("/tmp/refref-prepare-");
  try {
    await runCommand("/admission/tools/pnpm", ["install", "--frozen-lockfile", "--offline", "--frozen-store",
      "--ignore-scripts", "--store-dir=/admission/store", "--cache-dir=/admission/store/cache", "--pm-on-fail=error"],
      signal, cleanEnv(home), target);
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  } finally { rmSync(home, { recursive: true, force: true }); }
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
    await Promise.all(held.map(server => server[Symbol.asyncDispose]()));
  }
}
// A test VM grants access to a specific local daemon and its independently
// selected runner. A new approval invalidates any older runner selection.
export function approvedRunner(reportBytes, images) {
  const approved = JSON.parse(reportBytes);
  if (images.report !== hash("sha256", reportBytes) ||
      typeof images.runner !== "string" || !/^[0-9a-f]{64}$/.test(images.runner) ||
      typeof approved.images.postgres !== "string" || !/^[0-9a-f]{64}$/.test(approved.images.postgres))
    throw new Error("Unapproved test images");
  return { REFREF_POSTGRES_SHA256: approved.images.postgres, REFREF_RUNNER_SHA256: images.runner };
}

async function runTests(service, args, signal) {
  const socket = process.env.REFREF_DB_TEST_SOCKET;
  if (process.env.REFREF_DB_TEST_VM !== "isolated" || !/^\/run\/refref-test\/[a-z0-9-]+\.sock$/.test(socket ?? ""))
    throw new Error("Dedicated test engine required");
  const pins = `${socket}.images.json`;
  trusted("/run/refref-test", "isDirectory");
  trusted(socket, "isSocket");
  trusted(pins);
  const images = approvedRunner(readFileSync("/admission/report.json"), JSON.parse(readFileSync(pins, "utf8")));
  const { openTestRunner } = await import("./private-db-fixture.mjs");
  const scope = openTestRunner(socket, images);
  try {
    const project = scope.compose();
    await runCommand("/usr/bin/docker", project.startArgs, signal, scope.env);
    await runCommand("/usr/bin/docker", project.once(service, ...args), signal, scope.env);
  } finally {
    scope.close();
  }
}
async function main([command = "help", ...args]) {
  if (command === "help" && !args.length) {
    console.log("Commands: init | init-demo | check-ports | prepare | audit [--prod] | testdb | run [--transfer] <command...> | build | up | bootstrap | down | status | logs");
    return;
  }
  if (command === "init-demo" && args.length === 0) {
    initDemo();
    console.log("Demo credentials ready in ../.local/demo.env");
    return;
  }
  if (command === "check-ports" && !args.length) {
    try { await checkPorts(); }
    catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      console.error(`Local port ${error.port} is in use. No services started.`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === "init" && args.length === 0) {
    initEnvironment();
    console.log("Private configuration ready; credentials in ../.local/credentials.txt");
    return;
  }
  const transfer = command === "run" && args[0] === "--transfer";
  if (transfer) args.shift();
  const prod = command === "audit" && args.length === 1 && args[0] === "--prod";
  const operator = ["build", "up", "bootstrap", "status", "logs", "down"].includes(command);
  if (command === "run" ? !args[0] || args[0].startsWith("-")
    : (!operator && !["prepare", "audit", "testdb"].includes(command)) || (args.length && !prod))
    throw new Error("Expected a supported operation; run needs an executable");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    if (command === "prepare") return await prepareWorkspace(resolve(root, "..", "prepared"), controller.signal);
    const env = cleanEnv("/tmp");
    const verifier = ["/opt/refref/scripts/supply.mjs"];
    if (command === "audit") verifier.push(prod ? "--prod" : "--all");
    if (command === "down") verifier.push("--down");
    await runCommand("/opt/refref/bin/node", verifier, controller.signal, env);
    if (command === "audit") return;
    isolatedWorker();
    if (operator) {
      if (command === "build" || command === "up") headroom(command);
      const { privateCommand } = await import("./private-stack.mjs");
      const result = await privateCommand(command, local, (binary, argv, options) => {
        if (command === "build") headroom(command);
        return runCommand(binary, argv, controller.signal, options, root, true);
      });
      console.log(JSON.stringify(result));
      return;
    }
    headroom(command, "/tmp");
    const test = command === "run" ? args : ["pnpm", "-F", "@refref/coredb", "test:db", "test/schema.integration.test.ts"];
    await runTests(transfer ? "transfer" : "runner", test, controller.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (process.argv[1] === import.meta.filename) {
  main(process.argv.slice(2)).catch(() => {
    console.error("Private operation refused or failed. Check admission, isolation and local file permissions.");
    process.exitCode = 1;
  });
}
