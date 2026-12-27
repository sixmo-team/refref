import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";

const { migrationChains, migrationSources, migrateTestDatabase, verifyTestServer: verify } =
  createRequire(import.meta.url)("../scripts/migrate.mjs") as {
    migrationChains: { migrationsFolder: string; migrationsSchema: string; migrationsTable: string }[];
    migrationSources(): unknown;
    migrateTestDatabase(database: string, oid: string, requireComplete?: boolean): Promise<void>;
    verifyTestServer(admin: postgres.Sql, expected: string): Promise<void>;
  };
const options = { connect_timeout: 20, onnotice: () => {} };
const base = "refref_test";
/** Allow for clock skew between the test process and the PostgreSQL VM. */
export const clockSkew = 1_000;

/** No URL parser normalization, alternate hosts, query overrides or fragments. */
export function testDatabaseUrl() {
  const value = process.env.TEST_DATABASE_URL;
  if (!value)
    throw new Error("Database tests require TEST_DATABASE_URL from the isolated runner. See packages/coredb/README.md.");
  if (!/^postgres:\/\/refref_test:[a-f0-9]{64}@127\.0\.0\.1:5432\/refref_test$/.test(value) ||
      Object.keys(process.env).some((key) => /^PG[A-Z]/.test(key)))
    throw new Error("Invalid runner TEST_DATABASE_URL or inherited PostgreSQL settings.");
  return value;
}

function marker() {
  const value = process.env.REFREF_TEST_MARKER;
  if (!value || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value))
    throw new Error("Missing runner installation marker.");
  return value;
}

function databaseUrl(server: string, database: string) {
  return `${server.slice(0, -base.length)}${database}`;
}

async function databaseInfo(sql: postgres.Sql, name: string) {
  const [info] = await sql<{ oid: string; owned: boolean; datallowconn: boolean }[]>`
    SELECT oid::text, datdba=current_user::regrole AS owned, datallowconn
    FROM pg_database WHERE datname=${name}`;
  return info;
}

/** All chain identities, timestamps and file hashes contribute to the key. */
export function templateKey(chains = migrationChains) {
  const hash = createHash("sha256");
  for (const chain of chains) {
    hash.update(`${chain.migrationsSchema}.${chain.migrationsTable}\0`);
    for (const migration of readMigrationFiles(chain))
      hash.update(`${migration.folderMillis}:${migration.hash}\n`);
  }
  return hash.digest("hex").slice(0, 20);
}

async function template(admin: postgres.Sql, expected: string) {
  migrationSources();
  const name = `${base}_template_${templateKey()}`;
  await admin.begin(async (lock) => {
    await lock`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
    await verify(admin, expected);
    const existing = await databaseInfo(admin, name);
    if (existing) {
      if (!existing.owned || existing.datallowconn) throw new Error("Untrusted test template.");
      return;
    }
    // Never replace a left-over or another worker's in-progress database.
    const build = `${name}_${randomBytes(6).toString("hex")}`;
    await admin`CREATE DATABASE ${admin(build)}`;
    const info = await databaseInfo(admin, build);
    if (!info?.owned) throw new Error("Untrusted template build.");
    await migrateTestDatabase(build, info.oid);
    await admin`ALTER DATABASE ${admin(build)} WITH ALLOW_CONNECTIONS false`;
    await admin`ALTER DATABASE ${admin(build)} RENAME TO ${admin(name)}`;
  });
  return name;
}

/** Connect another worker to a run clone, never to the base or an arbitrary DSN. */
export function connectDatabase(url: string) {
  const server = testDatabaseUrl();
  if (!url.startsWith(`${server}_run_`) || !/^_[a-z0-9_]+$/.test(url.slice(server.length)))
    throw new Error("Expected a disposable runner database.");
  return postgres(url, {
    ...options, max: 4, connection: { statement_timeout: 20_000 },
  });
}

/** Only databases created by this invocation can be dropped. A killed run's
 * databases die with its tmpfs; no sweep by prefix or age, no child with a DSN. */
export async function startPostgres() {
  const server = testDatabaseUrl();
  const expected = marker();
  const admin = postgres(server, { ...options, max: 8 });
  try {
    await verify(admin, expected);
  } catch (error) {
    await admin.end();
    throw error;
  }
  const clients: postgres.Sql[] = [];
  const created = new Map<string, string>();
  let migrated: Promise<string> | undefined;
  const run = `${base}_run_${randomBytes(10).toString("hex")}`;
  const physical = (database: string) => {
    const name = `${run}_${database}`;
    if (!/^[a-z0-9_]+$/.test(database) || name.length > 63)
      throw new Error("Invalid or oversized test database name.");
    return name;
  };
  const url = (database: string) => databaseUrl(server, physical(database));
  const create = async (database: string, from?: string) => {
    const name = physical(database);
    await verify(admin, expected);
    await admin`CREATE DATABASE ${admin(name)} ${from ? admin`TEMPLATE ${admin(from)}` : admin``}`;
    const info = await databaseInfo(admin, name);
    if (!info?.owned) throw new Error("Not the owner of the created database.");
    created.set(name, info.oid);
    // A cached template cannot be opened directly. Reject a stale or forged
    // clone rather than "repairing" an incomplete cache on each run.
    if (from) await migrateTestDatabase(name, info.oid, true);
    return name;
  };
  return {
    createDatabase: (database: string) => create(database),
    async migrateDatabase(database: string) {
      const name = physical(database);
      const oid = created.get(name);
      if (!oid) throw new Error("Expected a run-owned database.");
      await verify(admin, expected);
      await migrateTestDatabase(name, oid);
    },
    createMigratedDatabase: async (database: string) =>
      create(database, await (migrated ??= template(admin, expected))),
    url,
    connect(database: string) {
      const sql = connectDatabase(url(database));
      clients.push(sql);
      return sql;
    },
    async close() {
      try {
        await Promise.all(clients.map((client) => client.end({ timeout: 1 })));
        for (const [name, oid] of created) {
          await verify(admin, expected);
          const info = await databaseInfo(admin, name);
          if (!info?.owned || info.oid !== oid) throw new Error("Refusing to drop a replaced test database.");
          await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
        }
      } finally {
        await admin.end();
      }
    },
  };
}

export async function databaseRemains(name: string) {
  const expected = marker();
  const admin = postgres(testDatabaseUrl(), { ...options, max: 1 });
  try {
    await verify(admin, expected);
    return !!(await databaseInfo(admin, name));
  } finally {
    await admin.end();
  }
}
