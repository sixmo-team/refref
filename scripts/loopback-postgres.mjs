import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { migrationChains } from "../packages/coredb/scripts/migrate.mjs";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(join(root, "packages/coredb/package.json"));
const postgres = require("postgres");
const { readMigrationFiles } = require("drizzle-orm/migrator");
const host = "127.0.0.1";
const secret = () => randomBytes(32).toString("hex");

// No host PostgreSQL, psql, Docker socket or existing data directory. Exercise
// the same two public migrations and least-privilege app role used in development.
export async function database(dir) {
  const data = join(dir, "data"), pass = join(dir, "pw"), port = 55432;
  const adminPassword = secret(), migrationPassword = secret(), applicationPassword = secret();
  const pg = (cmd, ...args) => execFileSync(join(process.env.REFREF_PG_BIN, cmd), args, {
    cwd: dir, timeout: 45000, encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8",
      ...(process.env.REFREF_PG_LIB && { LD_LIBRARY_PATH: process.env.REFREF_PG_LIB }) },
  });
  assert.match(pg("initdb", "--version"), /PostgreSQL\) 16\./);
  writeFileSync(pass, adminPassword, { flag: "wx", mode: 0o600 });
  pg("initdb", "-D", data, "-A", "scram-sha-256", "-U", "local_admin", "--pwfile", pass, "-E", "UTF8", "--locale=C");
  const start = () => pg("pg_ctl", "-D", data, "-l", join(dir, "postgres.log"), "-o", `-k ${dir} -p ${port} -h ${host} -c log_min_error_statement=panic`, "-w", "start");
  start();
  const stop = () => pg("pg_ctl", "-D", data, "-w", "-m", "fast", "stop");
  const url = (role, pw, db = "local_source") => `postgres://local_${role}:${pw}@${host}:${port}/${db}`;
  const ownerUrl = url("migrator", migrationPassword);
  const options = { max: 1, onnotice() {}, connect_timeout: 3 };
  async function using(uri, fn) {
    const sql = postgres(uri, options);
    try { return await fn(sql); } finally { await sql.end(); }
  }
  try {
    await using(url("admin", adminPassword, "postgres"), async sql => {
      const [row] = await sql`SELECT current_setting('data_directory') AS path`;
      assert.equal(row.path, data);
      await sql.unsafe(`CREATE ROLE local_migrator LOGIN PASSWORD '${migrationPassword}'`);
      await sql.unsafe(`CREATE ROLE local_app LOGIN PASSWORD '${applicationPassword}'`);
      await sql`CREATE DATABASE local_source OWNER local_migrator`;
    });
    await using(url("admin", adminPassword), async sql => {
      await sql`ALTER SCHEMA public OWNER TO local_migrator`;
      await sql`REVOKE ALL ON SCHEMA public FROM PUBLIC`;
    });
    const migrate = () => execFileSync("pnpm", ["db:migrate"], { cwd: root, timeout: 35000,
      env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: "inherit" });
    migrate();
    migrate();
    await using(ownerUrl, async sql => {
      for (const chain of migrationChains) {
        const rows = await sql`SELECT hash,created_at FROM drizzle.${sql(chain.migrationsTable)} ORDER BY id`;
        assert.deepEqual(rows.map(r => [r.hash, +r.created_at]), readMigrationFiles(chain).map(r => [r.hash, r.folderMillis]));
      }
      await sql`GRANT USAGE ON SCHEMA public TO local_app`;
      await sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO local_app`;
      await sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO local_app`;
    });
    const app = url("app", applicationPassword);
    await using(app, async sql => {
      const [rights] = await sql`SELECT NOT has_schema_privilege('drizzle','USAGE') AND NOT has_schema_privilege('public','CREATE')
        AND has_column_privilege('partner.console_admission','enabled','UPDATE')
        AND NOT has_table_privilege('partner.project_policy','UPDATE') AS valid`;
      assert.equal(rights.valid, true);
    });
    return { app, stop, start, using, provision: fn => using(ownerUrl, fn) };
  } catch (error) { stop(); throw error; }
}
