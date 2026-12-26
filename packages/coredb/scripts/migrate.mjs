import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The private runner and disposable templates use the same ordered list.
// A second chain needs its own journal and explicit catalog checks here.
export const migrationChains = [{
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  migrationsSchema: "drizzle",
  migrationsTable: "__drizzle_migrations",
}];

function lineage(valid) {
  if (!valid) throw new Error("Unrecognized migration lineage");
}

export function assertJournal(files, rows, complete) {
  lineage(files.length > 0 && rows.length <= files.length);
  lineage(!complete || files.length === rows.length);
  for (const [i, file] of files.entries()) {
    lineage(Number.isSafeInteger(file.folderMillis) && file.folderMillis > (files[i - 1]?.folderMillis ?? 0));
    if (i < rows.length) {
      lineage(rows[i].hash === file.hash && String(rows[i].created_at) === String(file.folderMillis));
    }
  }
}

// PG16 deparses the U btree expressions with redundant parentheses,
// implied text casts and default ordering. Keep string literals byte exact.
function indexShape(definition) {
  const table = /^CREATE (?:UNIQUE )?INDEX "?\w+"? ON (?:public\.)?"?(\w+)"? USING btree /.exec(definition)?.[1];
  lineage(table);
  const tokens = definition.replace(` ON public.${table} `, ` ON ${table} `)
    .replace(` ON public."${table}" `, ` ON ${table} `)
    .replace(`"${table}".`, "").match(/'(?:''|[^'])*'|"\w+"|"[^"\n]*"|::text\b|\bDESC NULLS FIRST\b|[\w]+|->>|->|[^();\s]/g);
  return JSON.stringify(tokens.filter(token => token !== "::text").map(token => {
    if (token.startsWith("'")) return token;
    if (token.startsWith('"')) {
      lineage(/^"\w+"$/.test(token));
      return token.slice(1, -1);
    }
    return token === "DESC NULLS FIRST" ? "DESC" : token;
  }));
}

export function assertIndexDefinitions(expected, actual) {
  lineage(expected.length === actual.length && actual.every(index => index.valid));
  const definitions = actual.map(index => indexShape(index.definition)).sort();
  lineage(expected.map(indexShape).sort().every((def, i) => def === definitions[i]));
}
async function checkUpstream(sql, files, complete) {
  const [catalog] = await sql`
    SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS journal,
      NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN
        ('public','information_schema','pg_catalog','pg_toast','drizzle','refref_guard')
        AND nspname !~ '^pg_(toast_)?temp_[0-9]+$') AS known_schemas,
      NOT EXISTS (SELECT FROM pg_extension WHERE extname NOT IN ('plpgsql','btree_gist')) AS known_extensions,
      NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='drizzle' AND NOT (
          (c.relname='__drizzle_migrations' AND c.relkind='r') OR
          (c.relname='__drizzle_migrations_id_seq' AND c.relkind='S') OR
          (c.relname='__drizzle_migrations_pkey' AND c.relkind='i'))) AS known_journal,
      NOT EXISTS (SELECT FROM pg_type WHERE typnamespace='public'::regnamespace
        AND typtype IN ('d','e','r','m')) AS known_types,
      EXISTS (SELECT FROM pg_extension WHERE extname='btree_gist') AS gist,
      EXISTS (SELECT FROM pg_constraint WHERE conname='program_enrollment_no_overlap'
        AND conrelid=to_regclass('public.program_enrollment') AND contype='x' AND convalidated) AS exclusion`;
  lineage(catalog.known_schemas && catalog.known_extensions && catalog.known_journal && catalog.known_types);
  const rows = catalog.journal
    ? await sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id`
    : [];
  assertJournal(files, rows, complete);
  // Refuse an F database, a journal pasted onto another schema, and dropped
  // or disabled guards. U's two historical SQL files are never rewritten.
  const expected = [];
  const indexes = [];
  for (const file of files.slice(0, rows.length)) {
    for (const statement of file.sql) {
      for (const [ddl] of statement.matchAll(/^CREATE (?:UNIQUE )?INDEX [^;]+;/gm)) indexes.push(ddl);
      for (const [, name] of statement.matchAll(/^CREATE TABLE "(\w+)"/gm)) expected.push(`r:${name}`);
      for (const [, name] of statement.matchAll(/sequence name "(\w+)"/gi)) expected.push(`S:${name}`);
      for (const [, name] of statement.matchAll(/^CREATE FUNCTION (\w+)\(/gm)) expected.push(`f:${name}`);
      for (const [, name, table, fn] of statement.matchAll(/^CREATE (?:CONSTRAINT )?TRIGGER (\w+) .*? ON (\w+) .*? EXECUTE FUNCTION (\w+)\(/gm)) {
        expected.push(`t:${table}:${name}:${fn}:O`);
      }
    }
  }
  const catalogIndexes = await sql`
    SELECT pg_get_indexdef(i.indexrelid) AS definition,
      i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AS valid
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
    WHERE c.relnamespace = 'public'::regnamespace
      AND NOT EXISTS (SELECT FROM pg_constraint k WHERE k.conindid=i.indexrelid AND k.contype IN ('p','u','x'))`;
  assertIndexDefinitions(indexes, catalogIndexes);
  const objects = await sql`
    SELECT relkind::text || ':' || relname AS name FROM pg_class
      WHERE relnamespace='public'::regnamespace AND relkind NOT IN ('i','I')
    UNION ALL SELECT 'f:' || proname FROM pg_proc p
      WHERE pronamespace='public'::regnamespace AND NOT EXISTS (
        SELECT FROM pg_depend WHERE classid='pg_proc'::regclass AND objid=p.oid AND deptype='e')
    UNION ALL SELECT concat_ws(':','t',c.relname,t.tgname,p.proname,t.tgenabled)
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal`;
  const actual = objects.map(({ name }) => name).sort();
  expected.sort();
  lineage(actual.length === expected.length && actual.every((name, i) => expected[i] === name));
  lineage(catalog.gist === (rows.length >= 2) && catalog.exclusion === catalog.gist);
}

export async function migratePrivate(url) {
  if (typeof url !== "string" || !/^postgres:\/\/refref_migrator:[0-9a-f]{64}@database:5432\/refref$/.test(url)) {
    throw new Error("Invalid private migration target");
  }
  return migrateChecked(url, process.env.REFREF_INSTALLATION_ID, "refref", "refref_migrator");
}

async function migrateChecked(url, marker, database, role) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(marker ?? "") ||
      Object.keys(process.env).some((key) => /^PG[A-Z]/.test(key))) {
    throw new Error("Missing installation marker or inherited PostgreSQL settings");
  }
  const [{ default: postgres }, { drizzle }, { migrate }, { readMigrationFiles }] = await Promise.all([
    import("postgres"), import("drizzle-orm/postgres-js"),
    import("drizzle-orm/postgres-js/migrator"), import("drizzle-orm/migrator"),
  ]);
  const sql = postgres(url, { max: 1, connect_timeout: 5, max_lifetime: null, onnotice() {} });
  try {
    // Pin the entire run, not just individual DDL statements. A lost session
    // must abort, never reconnect on a pool slot without the advisory lock.
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_lock(hashtextextended('refref:migrate', 0))`;
      const [target] = await tx`
        SELECT current_database()=${database} AND current_user=${role}
          AND session_user=current_user AND current_schema()='public'
          AND current_setting('server_version_num')::int / 10000 = 16
          AND current_setting('fsync')='on' AND current_setting('full_page_writes')='on'
          AND (SELECT marker::text FROM refref_guard.installation)=${marker}
          AND (SELECT datdba FROM pg_database WHERE datname=current_database())=r.oid
          AND (SELECT nspowner FROM pg_namespace WHERE nspname='public')=r.oid
          AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS valid
        FROM pg_roles r WHERE rolname=current_user`;
      if (!target?.valid) throw new Error("Wrong private PostgreSQL installation");
      // Drizzle's postgres-js migrator opens a transaction of its own. Inside
      // postgres.js begin(), the corresponding operation is a savepoint.
      const db = drizzle(Object.assign(tx, { options: sql.options, begin: (fn) => tx.savepoint(fn) }));
      for (const config of migrationChains) {
        const files = readMigrationFiles(config);
        await checkUpstream(tx, files, false);
        await migrate(db, config);
        await checkUpstream(tx, files, true);
      }
    });
  } finally {
    // Closing this single session releases its lock even after rollback.
    await sql.end();
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--demo") {
    const password = process.env.REFREF_DEMO_MIGRATOR;
    if (!/^[0-9a-f]{64}$/.test(password ?? "")) throw new Error("Missing demo credential");
    return migrateChecked(`postgres://refref_demo_migrator:${password}@postgres:5432/refref_demo`,
      process.env.REFREF_DEMO_ID, "refref_demo", "refref_demo_migrator");
  }
  if (process.argv.length !== 2) throw new Error("Unexpected migration options");
  const password = readFileSync("/run/secrets/refref_migrator", "utf8").replace(/\n$/, "");
  await migratePrivate(`postgres://refref_migrator:${password}@database:5432/refref`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error("Migration refused or failed; application startup blocked.");
    process.exitCode = 1;
  });
}
