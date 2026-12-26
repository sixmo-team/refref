import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, copyFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withIsolation } from "./isolation.mjs";

const source = resolve(import.meta.dirname, "..");
const bin = "/opt/refref/bin";
const node = `${bin}/node`;
const pnpm = "/admission/tools/pnpm";
const host = "127.0.0.1";
const port = "55432";
const secret = () => randomBytes(32).toString("hex");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const filters = ["webapp", "auth-app", "api", "core", "refer", "assets"].map(name => `--filter=@refref/${name}`);
const ports = [3000, 3001, 3002, 3004, 3005, 3006];
const read = file => readFileSync(file, "utf8");
const privateFile = (file, value, mode = 0o600) => writeFileSync(file, value, { flag: "wx", mode });

// Only the clean, independently admitted export is an input. In particular
// never copy a developer's ignored files, node_modules, Git links or caches.
function copyExport(root, env) {
  const audit = spawnSync(node, ["/opt/refref/scripts/supply.mjs"], { cwd: source, env, stdio: "ignore", timeout: 180_000 });
  assert.equal(audit.status, 0, "Independent P02 supply admission required");
  const { inputs } = JSON.parse(read("/admission/report.json"));
  for (const name of Object.keys(inputs)) {
    const target = join(root, name);
    assert.ok(target.startsWith(`${root}/`) && !/(^|\/)(?:dist|\.turbo|\.local)(\/|$)/.test(name));
    mkdirSync(dirname(target), { recursive: true });
    const path = join(source, name);
    copyFileSync(path, target);
    chmodSync(target, (lstatSync(path).mode & 0o100) | 0o600);
  }
}

// Detached process groups belong to this invocation alone. Never infer a
// kill target from a port, a name, an old pid file or another checkout.
function commands(cwd, env, signal) {
  const live = new Set();
  function start(binary, args, extra, diagnostic = false) {
    signal.throwIfAborted();
    const child = spawn(binary, args, { cwd, env: { ...env, ...extra }, detached: true,
      stdio: ["ignore", "ignore", diagnostic ? "pipe" : "ignore"] });
    let output = "";
    if (diagnostic) child.stderr.on("data", bytes => { if (output.length < 4096) output += bytes; });
    const done = new Promise(resolve => {
      child.once("error", () => resolve(null));
      child.once("close", code => resolve(code));
    });
    const kill = name => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, name); } catch (error) { if (error.code !== "ESRCH") throw error; }
    };
    let stopping;
    function stop() {
      if (!stopping) {
        kill("SIGTERM");
        const timer = setTimeout(() => kill("SIGKILL"), 5000);
        stopping = done.finally(() => { clearTimeout(timer); live.delete(stop); });
      }
      return stopping;
    }
    live.add(stop);
    return { stop, done, conflict: () => output.includes("Local port 3006 is in use"),
      alive: () => child.pid && child.exitCode === null && child.signalCode === null };
  }
  async function run(binary, args, extra, conflict = false) {
    const job = start(binary, args, extra, conflict);
    const timer = setTimeout(job.stop, conflict ? 30_000 : 300_000);
    try {
      const code = await job.done;
      signal.throwIfAborted();
      assert.equal(code, conflict ? 1 : 0, `${args.join(" ")} exited unexpectedly`);
      if (conflict) assert.ok(job.conflict(), "dev failed for a reason other than the occupied port");
    } finally { clearTimeout(timer); await job.stop(); }
  }
  const stop = () => Promise.all(Array.from(live, terminate => terminate()));
  signal.addEventListener("abort", stop, { once: true });
  return { start, run, stop };
}

function postgres(dir, env, credentials) {
  const data = join(dir, "pgdata");
  const pidFile = join(data, "postmaster.pid");
  const pass = join(dir, "admin-pass");
  const pgpass = join(dir, "pgpass");
  const roles = { local_admin: credentials.admin, local_migrator: credentials.migrator, local_app: credentials.app };
  privateFile(pass, `${roles.local_admin}\n`);
  privateFile(pgpass, Object.entries(roles).map(([name, value]) => `*:${port}:*:${name}:${value}\n`).join(""));
  function pg(name, args, input) {
    const result = spawnSync(`${bin}/${name}`, args, { cwd: dir, timeout: 60_000, encoding: "utf8", input,
      env: name === "psql" ? { ...env, PGPASSFILE: pgpass } : env, stdio: ["pipe", "pipe", "ignore"] });
    assert.equal(result.status, 0, `Disposable PG16 ${name} failed`);
    return result.stdout.trim();
  }
  function owned() {
    const [pid, directory, , serverPort] = read(pidFile).split("\n");
    assert.ok(/^[1-9]\d+$/.test(pid) && directory === data && serverPort === port &&
      lstatSync(data).uid === process.geteuid() && readlinkSync(`/proc/${pid}/cwd`) === data &&
      readlinkSync(`/proc/${pid}/exe`) === `${bin}/postgres`, "Not this test's PostgreSQL instance");
  }
  function sql(statement, role = "local_app", db = "local_source") {
    owned();
    return pg("psql", ["-XAtqw", "-v", "ON_ERROR_STOP=1", "-h", role === "local_admin" ? dir : host,
      "-p", port, "-U", role, "-d", db], statement);
  }
  return {
    url: role => `postgres://local_${role}:${roles[`local_${role}`]}@${host}:${port}/local_source`,
    sql,
    start() {
      assert.match(pg("initdb", ["--version"]), /PostgreSQL\) 16\./);
      pg("initdb", ["-D", data, "-U", "local_admin", "-A", "scram-sha-256", `--pwfile=${pass}`, "--locale=C", "-E", "UTF8"]);
      pg("pg_ctl", ["-D", data, "-l", join(dir, "postgres.log"), "-o", `-h ${host} -p ${port} -k ${dir}`, "-w", "-t", "40", "start"]);
      assert.equal(sql(`SELECT current_setting('data_directory')='${data}' AND current_setting('server_version_num')::int/10000=16
        AND current_setting('fsync')='on' AND current_setting('full_page_writes')='on'
        AND current_setting('synchronous_commit')='on' AND current_setting('listen_addresses')='${host}'`, "local_admin", "postgres"), "t");
      sql(`SET log_min_error_statement='panic';
        REVOKE ALL ON DATABASE postgres, template1 FROM PUBLIC;
        CREATE TABLE sentinel (marker uuid PRIMARY KEY);
        INSERT INTO sentinel VALUES ('${randomUUID()}');
        CREATE ROLE local_migrator LOGIN PASSWORD '${roles.local_migrator}';
        CREATE ROLE local_app LOGIN PASSWORD '${roles.local_app}';
        CREATE DATABASE local_source OWNER local_migrator;
        REVOKE ALL ON DATABASE local_source FROM PUBLIC;
        GRANT CONNECT ON DATABASE local_source TO local_app;`, "local_admin", "postgres");
      sql(`ALTER SCHEMA public OWNER TO local_migrator;
        REVOKE ALL ON SCHEMA public FROM PUBLIC;
        GRANT USAGE ON SCHEMA public TO local_app;`, "local_admin");
    },
    stop() {
      if (!existsSync(pidFile)) return;
      owned();
      pg("pg_ctl", ["-D", data, "-m", "fast", "-w", "-t", "40", "stop"]);
    },
  };
}

async function migrate(root, db, run) {
  const folder = join(root, "packages/coredb");
  const require = createRequire(join(folder, "package.json"));
  const { migrationChains } = require("./scripts/migrate.mjs");
  const { readMigrationFiles } = require("drizzle-orm/migrator");
  const url = db.url("migrator");
  assert.equal(db.sql(`SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace`, "local_migrator"), "0");
  assert.equal(migrationChains[0].migrationsFolder, join(folder, "drizzle"));
  await run(pnpm, ["db:migrate"], { DATABASE_URL: url });
  // P03 extension SQL is never applied loose. Follow only the same registered
  // chains as the migrator and the template runner, checking both journals.
  for (const [index, chain] of migrationChains.entries()) {
    if (index) {
      const client = require("postgres")(url, { max: 1, onnotice() {} });
      try {
        const { drizzle } = require("drizzle-orm/postgres-js");
        await require("drizzle-orm/postgres-js/migrator").migrate(drizzle(client), chain);
      } finally { await client.end(); }
    }
    const { migrationsSchema: schema, migrationsTable: table } = chain;
    assert.ok(/^\w+$/.test(schema) && /^\w+$/.test(table));
    const journal = db.sql(`SELECT hash,created_at FROM "${schema}"."${table}" ORDER BY id`, "local_migrator");
    assert.equal(journal, readMigrationFiles(chain).map(row => `${row.hash}|${row.folderMillis}`).join("\n"));
  }
  const schemas = migrationChains.length === 1 ? "public" : "public, partner";
  db.sql(`GRANT USAGE ON SCHEMA ${schemas} TO local_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schemas} TO local_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schemas} TO local_app;`, "local_migrator");
  assert.match(db.sql("\\dt public.*"), /^public\|workspace\|table\|local_migrator$/m);
  assert.equal(db.sql(`SELECT NOT has_schema_privilege('public','CREATE') AND NOT has_schema_privilege('drizzle','USAGE')
    AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    AND NOT EXISTS (SELECT FROM "user") AND NOT EXISTS (SELECT FROM workspace) AND NOT EXISTS (SELECT FROM project)
    FROM pg_roles WHERE rolname=current_user`), "t");
}

function listeners() {
  const active = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of read(file).trim().split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] === "0A") active.push(`${fields[1]}:${fields[9]}`);
    }
  }
  return active.sort();
}

function loopbackBindings(port, active) {
  const prefix = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}:`;
  return active.filter(binding => binding.startsWith(prefix));
}

function loopbackListener(port, active = listeners()) {
  const matching = loopbackBindings(port, active);
  assert.equal(matching.length, 1, `Expected a unique IPv4 loopback listener on ${port}`);
  return matching[0];
}

async function conflict(db, run) {
  const foreign = createServer(socket => socket.destroy());
  foreign.listen({ host, port: 3006, exclusive: true });
  await once(foreign, "listening");
  try {
    const snapshot = () => db.sql(`SELECT marker,xmin FROM sentinel;
      SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace ORDER BY relname;`, "local_admin", "postgres");
    const before = snapshot();
    const bindings = listeners();
    await run(pnpm, ["dev", ...filters], {}, true);
    assert.deepEqual(listeners(), bindings);
    assert.equal(snapshot(), before);
    assert.ok(foreign.listening && foreign.address().port === 3006);
  } finally { await foreign[Symbol.asyncDispose](); }
}

function configure(root, dir, db, credentials, stand) {
  const mail = join(dir, "mail.json");
  assert.equal(stand.smtpHost, "smtp.refref.test");
  assert.equal(stand.smtpPort, 465);
  privateFile(mail, JSON.stringify({
    settings: { REFREF_MAIL_TRANSPORT: "smtp", REFREF_SMTP_FROM: "accounts@example.test",
      REFREF_SMTP_HOST: stand.smtpHost, REFREF_SMTP_PORT: "465", REFREF_SMTP_TLS: "implicit" },
    destination: { transport: "smtp", host: stand.smtpHost, address: host, port: 465, tls: "implicit" },
  }), 0o400);
  const settings = `HOST=${host}\nDATABASE_URL=${db.url("app")}\n`;
  const auth = `BETTER_AUTH_SECRET=${credentials.auth}\nENABLE_PASSWORD_AUTH=true\nDISABLE_SIGN_UP=false\n`;
  for (const service of ["core", "api", "refer"]) {
    privateFile(join(root, `apps/${service}/.env`), settings + (service === "refer" ? "" : auth) +
      (service === "core" ? `REFREF_MAIL_FILE=${mail}\n` : ""));
  }
}

function checkBundles(root, credentials, apps) {
  for (const [directory, origin] of apps) {
    const cwd = join(root, "apps", directory);
    let publicOrigin = false;
    for (const name of globSync("**/*.{js,html,css}", { cwd })) {
      const bytes = readFileSync(join(cwd, name));
      assert.ok(!Object.values(credentials).some(value => bytes.includes(value)) &&
        !["DATABASE_URL", "BETTER_AUTH_SECRET", "REFREF_MAIL_FILE", "postgres://local_"].some(key => bytes.includes(key)),
        "Service credentials in public files");
      if (name.endsWith(".js") && bytes.includes(origin)) publicOrigin = true;
    }
    assert.ok(publicOrigin, `Missing local public endpoint in ${directory}`);
  }
}

async function http(port, path) {
  const response = await fetch(`http://${host}:${port}${path}`, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200, `HTTP ${port}${path}`);
  return Buffer.from(await response.arrayBuffer());
}

async function ready(jobs, signal, check) {
  const deadline = Date.now() + 180_000;
  do {
    assert.ok(jobs.every(job => job.alive()), "A dev or preview command exited");
    try { if (await check()) return; } catch (error) {
      if (!["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"].includes(error.cause?.code)) throw error;
    }
    await delay(250, undefined, { signal });
  } while (Date.now() < deadline);
  assert.fail("Local service did not reach the expected revision");
}

async function services(root, jobs, signal) {
  await ready(jobs, signal, async () => {
    for (const port of ports) await http(port, [3001, 3002, 3004].includes(port) ? "/health" : port === 3005 ? "/widget.js" : "/");
    return true;
  });
  const active = listeners();
  for (const port of ports) loopbackListener(port, active);
  assert.equal(digest(await http(3001, "/openapi")), digest(readFileSync(join(root, "apps/api/openapi.yaml"))));
}

async function portsReleased(run, signal) {
  // Turbo can finish before a closing child releases its socket. Observe it
  // without signalling any process that might have taken its place.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const active = listeners();
    if (ports.every(port => !loopbackBindings(port, active).length)) break;
    await delay(100, undefined, { signal });
  }
  await run(node, ["scripts/dev.mjs", "check-ports"]);
}

async function rebuild(root, run, jobs, signal) {
  const entries = [["widget", "widget", "widget/index.tsx"], ["attribution", "attribution-script", "index.ts"]];
  const prior = new Map();
  for (const [name, pkg, entry] of entries) {
    prior.set(name, digest(await http(3005, `/${name}.js`)));
    const path = join(root, `packages/${pkg}/src/${entry}`);
    writeFileSync(path, `${read(path)}\nperformance.mark("local-${randomUUID()}");\n`);
  }
  await run(pnpm, ["-F", "@refref/widget", "-F", "@refref/attribution-script", "build"]);
  for (const [name, pkg] of entries) {
    const hash = digest(readFileSync(join(root, `packages/${pkg}/dist/${pkg}.umd.js`)));
    assert.notEqual(hash, prior.get(name));
    await ready(jobs, signal, async () => digest(await http(3005, `/${name}.js`)) === hash);
  }
}

async function register(browser, stand, email, password) {
  const page = await browser.newPage();
  const { app, auth, core } = stand.origins;
  await page.goto(`${auth}/sign-up?${new URLSearchParams({ redirectTo: `${app}/` })}`);
  await page.locator('input[name="name"]').fill("Local owner");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  const confirm = page.locator('input[name="confirmPassword"]');
  if (await confirm.count()) await confirm.fill(password);
  const [signup] = await Promise.all([
    page.waitForResponse(r => r.url() === `${core}/api/auth/sign-up/email` && r.request().method() === "POST"),
    page.locator('form button[type="submit"]').click(),
  ]);
  const { user } = await signup.json();
  assert.ok(signup.ok() && user.id && user.email === email && !user.emailVerified);
  await page.waitForURL(url => url.origin === auth && url.pathname === "/check-email");
  const { html } = await stand.readMail(email);
  const link = new URL(/href="([^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&"));
  assert.ok(link.origin === auth && link.pathname === "/verify-email" && link.searchParams.get("token") && !link.username && !link.password);
  const [verification] = await Promise.all([
    page.waitForResponse(r => {
      const url = new URL(r.url());
      return url.origin === core && url.pathname === "/api/auth/verify-email" && r.request().method() === "GET" &&
        url.searchParams.get("token") === link.searchParams.get("token");
    }),
    page.goto(link.href, { waitUntil: "domcontentloaded" }),
  ]);
  assert.ok(verification.ok());
  await page.close();
  return user.id;
}

async function session(page, core) {
  return page.evaluate(async url => {
    const response = await fetch(url, { credentials: "include", redirect: "error", cache: "no-store" });
    if (!response.ok) throw new Error("Session lookup failed");
    const { user, session } = await response.json();
    return { id: user.id, verified: user.emailVerified, session: session.id };
  }, `${core}/api/auth/get-session`);
}

async function journey(root, env, db, commands, stand, signal, credentials) {
  const { app, api, auth, core } = stand.origins;
  const { run, start } = commands;
  const { chromium } = createRequire(join(root, "apps/api/package.json"))("playwright");
  const browser = await chromium.launch({ executablePath: `${bin}/chromium`, chromiumSandbox: true, env, headless: true,
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  let phase = "account creation and TLS verification";
  try {
    const projects = join(root, "apps/webapp/src/routes/_app/$workspaceId/_shell/projects.tsx");
    const heading = "Set up your first Project";
    const template = read(projects);
    const revision = version => writeFileSync(projects, template.replace(heading, `${heading} ${version}`));
    revision("v1");
    const dev = selected => start(pnpm, ["dev", ...selected], { NODE_EXTRA_CA_CERTS: stand.caFile });
    const jobs = [dev(filters)];
    await services(root, jobs, signal);
    const email = `${randomUUID()}@example.test`;
    const owner = await register(browser, stand, email, credentials.password);
    phase = "Console sign-in";
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(app);
    await page.waitForURL(url => url.origin === auth && url.pathname === "/sign-in");
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[name="password"]').fill(credentials.password);
    await page.locator('form button[type="submit"]').click();
    const visible = (tab, version) => tab.getByRole("heading", { name: `${heading} ${version}`, exact: true }).waitFor();
    await visible(page, "v1");
    assert.equal(new URL(page.url()).origin, app);
    const login = await session(page, core);
    assert.ok(login.verified && login.id === owner && login.session);
    assert.equal(db.sql(`SELECT u.id FROM "user" u JOIN workspace_member m ON u.id=m.user_id
      WHERE u.email='${email}' AND u.email_verified AND m.role='owner'`), owner);
    phase = "Console hot reload";
    const document = await page.evaluate(() => performance.timeOrigin);
    revision("v2");
    await visible(page, "v2");
    assert.equal(await page.evaluate(() => performance.timeOrigin), document, "Full reload instead of HMR");
    phase = "Assets rebuild";
    await rebuild(root, run, jobs, signal);
    checkBundles(root, credentials, [["assets/public", api]]);
    phase = "API watch restart";
    const listener = loopbackListener(3001);
    const spec = join(root, "apps/api/openapi.yaml");
    const route = join(root, "apps/api/src/routes/openapi.ts");
    writeFileSync(spec, `${read(spec)}\n# ${randomUUID()}\n`);
    writeFileSync(route, `${read(route)}\n`);
    const expected = digest(readFileSync(spec));
    await ready(jobs, signal, async () => digest(await http(3001, "/openapi")) === expected);
    assert.notEqual(loopbackListener(3001), listener);
    await services(root, jobs, signal);
    await page.reload();
    await visible(page, "v2");
    assert.deepEqual(await session(page, core), login);
    await page.close();
    phase = "Static preview";
    await jobs.pop().stop();
    await portsReleased(run, signal);
    await run(pnpm, ["-F", "@refref/webapp", "-F", "@refref/auth-app", "build"]);
    checkBundles(root, credentials, [["webapp/dist", core], ["auth/dist", core]]);
    jobs.push(dev(filters.slice(2)));
    await ready(jobs, signal, async () => (await http(3004, "/health")).length > 0);
    for (const name of ["webapp", "auth-app"]) jobs.push(start(pnpm, ["-F", `@refref/${name}`, "preview"]));
    await services(root, jobs, signal);
    for (const [name, port] of [["webapp", 3000], ["auth", 3006]]) {
      assert.equal(digest(await http(port, "/")), digest(readFileSync(join(root, `apps/${name}/dist/index.html`))));
    }
    const signedOut = await browser.newPage();
    await signedOut.goto(`${auth}/sign-in`);
    await signedOut.locator('input[name="password"]').waitFor();
    const preview = await context.newPage();
    await preview.goto(app);
    await visible(preview, "v2");
    assert.deepEqual(await session(preview, core), login);
    assert.equal(db.sql(`SELECT (SELECT count(*) FROM "user"),(SELECT count(*) FROM workspace),
      (SELECT count(*) FROM project),(SELECT count(*) FROM program)`), "1|1|0|0");
  } catch {
    // Browser call logs may include the password, verification URL or cookie.
    throw new Error(`Local source acceptance failed: ${phase}`);
  } finally { await browser.close(); }
}

test("localSourceLoop: occupied port, local account, hot reload, rebuild, API restart and both previews", async t => {
  assert.ok(process.platform === "linux" && process.geteuid() !== 0 && process.execPath === node &&
    realpathSync(source) === source && !existsSync("/run/docker.sock") && !existsSync("/var/run/docker.sock") &&
    Object.values(networkInterfaces()).flat().every(address => address.internal) &&
    Object.keys(process.env).every(name => ["NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID"].includes(name)),
    "Requires an empty environment and a dedicated, unprivileged P02 loopback worker");
  await withIsolation({ profile: "local-source", project: `source-${randomUUID()}`, mail: "smtp", smtpPort: 465, webhook: false }, async stand => {
    assert.deepEqual(stand.origins, {
      app: "http://localhost:3000", api: "http://localhost:3001", refer: "http://localhost:3002",
      core: "http://localhost:3004", assets: "http://localhost:3005", auth: "http://localhost:3006",
    });
    const dir = mkdtempSync("/tmp/refref-source-");
    const root = join(dir, "checkout");
    const env = { PATH: `${bin}:/admission/tools:/usr/bin:/bin`, HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"), CI: "true",
      COREPACK_ENABLE_NETWORK: "0", NPM_CONFIG_USERCONFIG: "/dev/null", NPM_CONFIG_OFFLINE: "true",
      NEXT_TELEMETRY_DISABLED: "1", TURBO_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1", TURBO_DAEMON: "false",
      HOST: host, VITE_REFREF_API_ENDPOINT: stand.origins.api, VITE_ENABLE_PASSWORD_AUTH: "true", VITE_DISABLE_SIGN_UP: "false" };
    const controller = new AbortController();
    const abort = () => controller.abort();
    const signal = AbortSignal.any([t.signal, controller.signal, AbortSignal.timeout(1_200_000)]);
    const cmd = commands(root, env, signal);
    const credentials = { admin: secret(), migrator: secret(), app: secret(), auth: secret(), password: randomUUID() };
    let db;
    const interrupts = ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const name of interrupts) process.on(name, abort);
    try {
      // Playwright itself (not just Chromium) needs a private writable home.
      for (const key of ["HOME", "TMPDIR"]) {
        mkdirSync(env[key], { mode: 0o700 });
        process.env[key] = env[key];
      }
      copyExport(root, env);
      await cmd.run(node, ["scripts/dev.mjs", "prepare"]);
      await cmd.run(node, ["scripts/dev.mjs", "check-ports"]);
      db = postgres(dir, env, credentials);
      db.start();
      await conflict(db, cmd.run);
      await cmd.run(node, ["scripts/dev.mjs", "check-ports"]);
      await migrate(root, db, cmd.run);
      // Direct Assets builds need the generated workspace types on a pristine export.
      await cmd.run(pnpm, ["exec", "turbo", "run", "build", "--filter=@refref/widget^...", "--force"]);
      await cmd.run(pnpm, ["-F", "@refref/assets", "build"]);
      checkBundles(root, credentials, [["assets/public", stand.origins.api]]);
      configure(root, dir, db, credentials, stand);
      await journey(root, env, db, cmd, stand, signal, credentials);
      await cmd.stop();
      await portsReleased(cmd.run, signal);
      const { attempts } = await stand.trace();
      for (const [source, channel, port] of [["browser", "http", 3000], ["browser", "http", 3006],
        ["browser", "ws", 3000], ["backend", "smtp", 465], ["backend", "postgres", 55432]]) {
        assert.ok(attempts.some(event => event.source === source && event.channel === channel && event.port === port));
      }
      signal.throwIfAborted();
    } finally {
      for (const name of interrupts) process.off(name, abort);
      try { await cmd.stop(); } finally {
        delete process.env.HOME;
        delete process.env.TMPDIR;
        db?.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
