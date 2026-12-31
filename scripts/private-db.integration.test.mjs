import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fixture } from "./private-db-fixture.mjs";

test("offline Compose config: pinned images, no published database or inherited DSN", (t) => {
  const { compose, env, run } = fixture(t, "config");
  const privateDB = JSON.parse(run(["compose", "--env-file", "/dev/null", "-p", "rr-boundary",
    "--profile", "private", "-f", "compose.private.yml", "config", "--format", "json"])).services;
  const { database, runner, transfer } = compose("test").config().services;
  for (const service of [privateDB.database, database, privateDB.migrate, runner, transfer]) {
    assert.match(service.image, /@sha256:[a-f0-9]{64}$/);
    assert.equal(service.pull_policy, "never");
    assert.equal(service.ports, undefined);
    assert.equal(service.read_only, true);
    assert.equal(service.environment?.DATABASE_URL, undefined);
    assert.equal(service.environment?.POSTGRES_PASSWORD, undefined);
  }
  assert.equal(database.network_mode, "none");
  for (const job of [runner, transfer]) assert.equal(job.network_mode, "service:database");
  const input = transfer.volumes.find(volume => volume.target === "/inputs");
  assert.equal(input.source, "/run/refref-transfer/inputs");
  assert.equal(input.type, "bind");
  assert.equal(input.read_only, true);
  assert.notEqual(input.bind?.create_host_path, true);
  for (const service of [...Object.values(privateDB), database, runner])
    assert.ok(!service.volumes?.some(volume => volume.target === "/inputs"));
  assert.equal(privateDB.migrate.depends_on.database.condition, "service_healthy");
  assert.equal(privateDB.backend.depends_on.migrate.condition, "service_completed_successfully");
  assert.equal(privateDB.gateway.depends_on.backend.condition, "service_healthy");
  for (const job of [runner, transfer]) assert.equal(job.depends_on.database.condition, "service_healthy");
  assert.deepEqual(privateDB.migrate.secrets.map((s) => s.source), ["refref_migrator"]);
  delete env.REFREF_POSTGRES_SHA256;
  assert.throws(() => compose("test").config(), /REFREF_POSTGRES_SHA256/);
});

function psql(client, id, role, database, query) {
  return client(["exec", "-i", id, "sh", "-ec",
    'export PGPASSWORD="$(cat /run/secrets/"$1")"; exec psql -XAtq -h 127.0.0.1 -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -U "$1" -d "$2"',
    "psql", role, database], query);
}
const settings = "SHOW fsync; SHOW full_page_writes;";

test("privateDbBoundary: reject foreign lineage, serialize first migration, replay, enforce DML and reject drift", async (t) => {
  const { compose, docker, run, asyncRun } = fixture(t, "private");
  const project = compose();
  const id = project.start();
  const admin = (query) => psql(run, id, "refref_admin", "refref", query);
  const app = (query) => psql(run, id, "refref_app", "refref", query);
  const migrate = project.once("migrate");
  assert.equal(admin(settings), "on\non");
  admin("CREATE TABLE public.org(id int);");
  assert.notEqual(docker(migrate).status, 0);
  assert.equal(admin("SELECT to_regnamespace('drizzle') IS NULL;"), "t");
  admin("DROP TABLE public.org;");
  await Promise.all([asyncRun(migrate), asyncRun(migrate)]);
  run(migrate);
  const folder = new URL("../packages/coredb/drizzle/", import.meta.url);
  const { entries } = JSON.parse(readFileSync(new URL("meta/_journal.json", folder)));
  const journal = "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id;";
  const expected = entries.map(({ tag, when }) => `${createHash("sha256").update(readFileSync(new URL(`${tag}.sql`, folder))).digest("hex")}|${when}`);
  assert.deepEqual(admin(journal).split("\n"), expected);
  assert.deepEqual(entries.map((entry) => entry.tag), ["0000_baseline", "0001_guards"]);
  const extension = new URL("../packages/coredb/partner-drizzle/", import.meta.url);
  const partnerEntries = JSON.parse(readFileSync(new URL("meta/_journal.json", extension))).entries;
  const partnerJournal = "SELECT hash, created_at FROM drizzle.partner_migrations ORDER BY id;";
  assert.deepEqual(partnerEntries.map(row => row.tag), ["0000_partner", "0001_partner_guards", "0002_console_admission", "0003_offer", "0004_settlement", "0005_wallet_exposure"]);
  assert.deepEqual(admin(partnerJournal).split("\n"), partnerEntries.map(({ tag, when }) =>
    `${createHash("sha256").update(readFileSync(new URL(`${tag}.sql`, extension))).digest("hex")}|${when}`));
  assert.equal(app(`SELECT has_table_privilege('partner.console_admission','INSERT') AND
    has_column_privilege('partner.console_admission','enabled','UPDATE') AND
    NOT has_column_privilege('partner.console_admission','user_id','UPDATE') AND
    NOT has_table_privilege('partner.account_state','UPDATE') AND
    NOT has_table_privilege('partner.project_policy','INSERT')`), "t");
  assert.equal(app('SELECT (SELECT count(*) FROM "user"), (SELECT count(*) FROM workspace), (SELECT count(*) FROM project);'), "0|0|0");
  assert.equal(app("SHOW statement_timeout; SHOW lock_timeout; SHOW idle_in_transaction_session_timeout;"), "5s\n2s\n10s");
  assert.equal(app("INSERT INTO workspace (id,name) VALUES ('synthetic','test') RETURNING id;"), "synthetic");
  for (const query of ["CREATE TABLE public.denied (id int);", "CREATE TEMP TABLE denied(id int);", journal, partnerJournal,
    "CREATE TABLE partner.denied (id int);", "UPDATE partner.console_admission SET user_id=user_id;",
    "SET ROLE refref_migrator;", "CREATE DATABASE denied;", "DELETE FROM refref_guard.installation;"]) {
    const denied = psql(docker, id, "refref_app", "refref", query);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /42501/);
  }
  admin("ALTER TABLE project DISABLE TRIGGER project_boundary_guard;");
  assert.notEqual(docker(migrate).status, 0);
  admin("ALTER TABLE project ENABLE TRIGGER project_boundary_guard;");
  run(migrate);
  const restore = admin("SELECT pg_get_indexdef('public.participant_external_unique'::regclass);");
  admin("DROP INDEX public.participant_external_unique;");
  assert.notEqual(docker(migrate).status, 0);
  for (const index of [
    "CREATE INDEX participant_external_unique ON participant(project_id,kind,external_id) WHERE external_id IS NOT NULL",
    "CREATE UNIQUE INDEX participant_external_unique ON participant(project_id,kind,external_id) WHERE external_id IS NULL",
    "CREATE UNIQUE INDEX participant_external_unique ON participant(kind,external_id) WHERE external_id IS NOT NULL",
  ]) {
    admin(index);
    assert.notEqual(docker(migrate).status, 0);
    assert.deepEqual(admin(journal).split("\n"), expected);
    admin("DROP INDEX public.participant_external_unique;");
  }
  admin(restore);
  run(migrate);
  admin("UPDATE drizzle.__drizzle_migrations SET hash='corrupt' WHERE id=1;");
  const corrupted = admin(journal);
  assert.notEqual(docker(migrate).status, 0);
  assert.equal(admin(journal), corrupted);
  assert.equal(admin(settings), "on\non");
});

test("runnerBoundary: reject redirected and stale targets; never sweep active, stale-prefix or replaced databases", (t) => {
  const { compose, run, docker } = fixture(t, "test");
  const project = compose();
  const id = project.start();
  const admin = (query) => psql(run, id, "refref_test_admin", "refref_test", query);
  const runner = (...args) => project.once("runner", ...args);
  const payload = "space and ; $(not-a-shell) --pull always";
  const result = run(runner("node", "--input-type=module", "-e", `
    import { readdirSync } from 'node:fs';
    import assert from 'node:assert/strict';
    assert.deepEqual(readdirSync('/run/secrets'), ['refref_test']);
    assert.equal(process.env.DATABASE_URL, undefined);
    assert.equal(process.env.DOCKER_HOST, undefined);
    assert.equal(new URL(process.env.TEST_DATABASE_URL).username, 'refref_test');
    process.stdout.write(process.argv[1]);
  `, payload));
  assert.equal(result, payload);
  assert.equal(admin(settings), "off\noff");
  admin("CREATE TABLE control (id int); INSERT INTO control VALUES (31); CREATE DATABASE refref_test_run_0_fake;");
  const control = "SELECT id FROM control; SELECT datname FROM pg_database ORDER BY datname;";
  const before = admin(control);
  run(runner("node", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { cpSync, readFileSync, writeFileSync } from 'node:fs';
    import { startPostgres, databaseRemains, templateKey } from './packages/coredb/test/disposable-postgres.ts';
    const require = createRequire(new URL('./packages/coredb/package.json', import.meta.url));
    const { migrationChains } = require('./scripts/migrate.mjs');
    const copy = '/tmp/chain';
    cpSync(migrationChains[0].migrationsFolder, copy, { recursive: true });
    const copied = [{ ...migrationChains[0], migrationsFolder: copy }, ...migrationChains.slice(1)];
    assert.equal(templateKey(copied), templateKey());
    const journal = JSON.parse(readFileSync(copy+'/meta/_journal.json'));
    journal.entries.push({ idx: journal.entries.length, version: '7', when: journal.entries.at(-1).when+1, tag:'extra', breakpoints:true });
    writeFileSync(copy+'/extra.sql', 'SELECT 1;');
    writeFileSync(copy+'/meta/_journal.json', JSON.stringify(journal));
    assert.notEqual(templateKey(copied), templateKey());
    const env = process.env, url = env.TEST_DATABASE_URL, marker = env.REFREF_TEST_MARKER;
    for (const bad of [url+'?host=other', url+'#', url.replace(':5432/',':5433/'), url.replace('127.0.0.1','localhost'), url.replace('/refref_test','/postgres'), url.replace('refref_test:', 'refref_test_admin:')]) {
      env.TEST_DATABASE_URL = bad;
      await assert.rejects(startPostgres(), /TEST_DATABASE_URL/);
    }
    env.TEST_DATABASE_URL = url;
    env.REFREF_TEST_MARKER = crypto.randomUUID();
    await assert.rejects(startPostgres(), /marker/);
    env.REFREF_TEST_MARKER = marker;
    const a = await startPostgres();
    const active = await a.createMigratedDatabase('active');
    const db = a.connect('active');
    await db\u0060insert into workspace (id,name) values ('active','test')\u0060;
    const b = await startPostgres();
    const clone = await b.createMigratedDatabase('other');
    await b.close();
    assert.equal(await databaseRemains(clone), false);
    assert.equal(await databaseRemains(active), true);
    assert.equal((await db\u0060select id from workspace\u0060)[0].id, 'active');
    assert.equal(await databaseRemains('refref_test_run_0_fake'), true);
    await a.close();
    assert.equal(await databaseRemains(active), false);
    const replaced = await startPostgres();
    const victim = await replaced.createDatabase('replaced');
    const sql = require('postgres')(url, { max: 1 });
    await sql.unsafe('DROP DATABASE '+victim);
    await sql.unsafe('CREATE DATABASE '+victim);
    await assert.rejects(replaced.close(), /replaced/);
    assert.equal(await databaseRemains(victim), true);
    await sql.end();
  `));
  assert.equal(admin("SELECT count(*) FROM pg_database WHERE datname LIKE 'refref_test_template_%';"), "1");
  const after = admin(control).split("\n").filter((line) => !line.startsWith("refref_test_template_") && !line.endsWith("_replaced")).join("\n");
  assert.equal(after, before);
  for (const [pkg, suite] of [["api", "request-limits.db"], ["core", "app.db"], ["coredb", "schema.integration"]]) {
    const args = ["pnpm", "-F", `@refref/${pkg}`, "test:db", `test/${suite}.test.ts`, "--reporter=json", "--outputFile=/tmp/result.json"];
    run(runner("sh", "-ec", '"$@"; node -e \'const r=require("/tmp/result.json"); if (!r.success || !(r.numPassedTests>0) || r.numPendingTests || r.numTodoTests) process.exit(1)\'', "suite", ...args));
    const missing = docker(runner("env", "-u", "TEST_DATABASE_URL", ...args.slice(0, -2)));
    assert.notEqual(missing.status, 0);
    assert.match(missing.stdout + missing.stderr, /require TEST_DATABASE_URL/);
  }
  admin("UPDATE refref_guard.installation SET marker=gen_random_uuid();");
  const wrong = admin(control);
  const refusal = docker(runner("node", "--input-type=module", "-e", "import { startPostgres } from './packages/coredb/test/disposable-postgres.ts'; await startPostgres()"));
  assert.notEqual(refusal.status, 0);
  assert.match(refusal.stderr, /marker/);
  assert.equal(admin(control), wrong);
  assert.equal(admin(settings), "off\noff");
});
