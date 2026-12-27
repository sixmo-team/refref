import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const registrations = {
  drizzle: ["0000_baseline", "0001_guards"],
  "partner-drizzle": ["0000_partner", "0001_partner_guards", "0002_console_admission", "0003_offer", "0004_settlement", "0005_wallet_exposure"],
};
export const migrationChains = Object.freeze(Object.keys(registrations).map(folder => Object.freeze({
  migrationsFolder: fileURLToPath(new URL(`../${folder}`, import.meta.url)),
  migrationsSchema: "drizzle",
  migrationsTable: folder === "drizzle" ? "__drizzle_migrations" : "partner_migrations",
})));

class MigrationSourceError extends Error {}

export function assertRegistration(folder, journal) {
  const tags = registrations[folder];
  if (journal?.dialect !== "postgresql" || journal.version !== "7" || !Array.isArray(journal.entries)) {
    throw new MigrationSourceError(`Invalid ${folder}/meta/_journal.json`);
  }
  for (const [i, tag] of tags.entries()) {
    const step = journal.entries[i];
    if (step?.tag !== tag || step.idx !== i || step.version !== journal.version || step.breakpoints !== true ||
        !Number.isSafeInteger(step.when) || step.when <= (journal.entries[i - 1]?.when ?? 0)) {
      throw new MigrationSourceError(`Missing or invalid ${folder} registration: ${tag}`);
    }
  }
  if (journal.entries.length !== tags.length) throw new MigrationSourceError(`Unknown ${folder} registration`);
}

// Check both complete source chains before any DDL, even for an empty database.
// Importing the runner (including the URL and catalog guards) needs no generated files.
export function migrationSources() {
  return Object.entries(registrations).map(([folder, tags], index) => {
    const { migrationsFolder } = migrationChains[index];
    function metadata(name) {
      try {
        return JSON.parse(readFileSync(join(migrationsFolder, "meta", name), "utf8"));
      } catch {
        throw new MigrationSourceError(`Missing or invalid ${folder}/meta/${name} (${tags.join(", ")})`);
      }
    }
    assertRegistration(folder, metadata("_journal.json"));
    const files = new Set(readdirSync(migrationsFolder).filter(name => name.endsWith(".sql")));
    let previous = "00000000-0000-0000-0000-000000000000";
    let baseline;
    const ids = new Set([previous]);
    for (const tag of tags) {
      const sql = `${tag}.sql`;
      const info = files.delete(sql) && statSync(join(migrationsFolder, sql), { throwIfNoEntry: false });
      if (!info || !info.isFile() || !info.size) throw new MigrationSourceError(`Missing or invalid ${folder}/${sql}`);
      const name = `${tag.slice(0, 4)}_snapshot.json`;
      const snapshot = metadata(name);
      const tables = Object.keys(snapshot?.tables ?? {});
      if (snapshot?.dialect !== "postgresql" || snapshot.version !== "7" || snapshot.prevId !== previous ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(snapshot.id) || ids.has(snapshot.id) ||
          !tables.length || !tables.every(key => {
            const table = snapshot.tables[key];
            return key === `${index ? "partner" : "public"}.${table?.name}` &&
              Object.keys(table?.columns ?? {}).length && Object.values(table.columns).every(column =>
                column?.name && column.type && typeof column.notNull === "boolean") &&
              ["compositePrimaryKeys", "uniqueConstraints", "foreignKeys", "checkConstraints"].every(field =>
                table[field] && typeof table[field] === "object" && !Array.isArray(table[field]));
          }) ||
          (index && (!tables.includes("partner.project_policy") || !tables.includes("partner.console_admission")))) {
        throw new MigrationSourceError(`Invalid ${folder}/meta/${name}`);
      }
      ids.add(snapshot.id);
      previous = snapshot.id;
      baseline ??= snapshot.tables;
    }
    if (files.size) throw new MigrationSourceError(`Unregistered SQL in ${folder}`);
    return baseline;
  });
}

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
  const target = /^CREATE (?:UNIQUE )?INDEX "?\w+"? ON (?:(?:"?(public|partner)"?)\.)?"?(\w+)"? USING btree /.exec(definition);
  lineage(target);
  const [, schema = "public", table] = target;
  // Drizzle qualifies extension predicates with both schema and table.
  // PG drops both qualifiers. Never strip lookalike bytes inside a literal.
  const qualifier = new RegExp(`'(?:''|[^'])*'|(?:"${schema}"\\.)?"${table}"\\.`, "g");
  const tokens = definition.replace(/ ON .*? USING btree /, ` ON ${schema}.${table} USING btree `)
    .replace(qualifier, token => token.startsWith("'") ? token : "")
    .match(/'(?:''|[^'])*'|"\w+"|"[^"\n]*"|::text\b|\bDESC NULLS FIRST\b|[\w]+|->>|->|[^();\s]/g);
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

// Both current chains have one generated baseline followed by custom guards/data.
// A partner trigger on public belongs to the partner prefix, not to the U baseline.
function expectedObjects(files, count, tables, objects, indexes, partnerKeys) {
  if (!count) return;
  let commissionNet;
  const functions = new Map();
  for (const [table, model] of Object.entries(tables)) {
    for (const column of Object.values(model.columns)) {
      const type = column.type === "timestamp" ? "timestamp without time zone" : column.type;
      objects.push(`c:${table}:${column.name}:${type}:${Number(column.notNull)}`);
      if (column.primaryKey) objects.push(`p:${table}:${model.name}_pkey`);
    }
    for (const [key, kind] of [["compositePrimaryKeys", "p"], ["uniqueConstraints", "u"],
      ["foreignKeys", "f"], ["checkConstraints", "c"]]) {
      for (const name of Object.keys(model[key])) objects.push(`${kind}:${table}:${name.slice(0, 63)}`);
    }
  }
  const qualified = name => name.includes(".") ? name : `public.${name}`;
  for (let i = 0; i < count; i++) {
    for (const statement of files[i].sql) {
      for (const [ddl] of statement.matchAll(/^CREATE (?:UNIQUE )?INDEX [^;]+;/gm)) indexes.push(ddl);
      for (const [, schema = "public", name] of statement.matchAll(/^CREATE TABLE (?:"(\w+)"\.)?"(\w+)"/gm)) {
        objects.push(`r:${schema}.${name}`);
      }
      for (const [, name] of statement.matchAll(/sequence name "(\w+)"/gi)) objects.push(`S:public.${name}`);
      // Baseline foreign keys come from the snapshot. Custom ALTERs may
      // declare several composite keys on the same table in one statement.
      if (i > 0) {
        for (const [, table, additions] of statement.matchAll(/^ALTER TABLE partner\.(\w+)\s+([^;]+);/gm)) {
          for (const clause of additions.split(/,\s*(?=ADD CONSTRAINT )/)) {
            const key = /^ADD CONSTRAINT (\w+)\s+(FOREIGN KEY[^;]+)$/.exec(clause);
            lineage(key);
            const [, name, definition] = key;
            lineage(partnerKeys?.[`${table}:${name}`]?.replace(/\s+/g, "") === definition.replace(/\s+/g, ""));
            objects.push(`f:partner.${table}:${name}`);
          }
        }
      }
      for (const [, query] of statement.matchAll(/^CREATE VIEW partner\.commission_net AS\s+(SELECT [^;]+);/gm)) {
        lineage(!commissionNet);
        commissionNet = query;
        objects.push("v:partner.commission_net", "rule:partner.commission_net:_RETURN:1:O:1");
      }
      for (const [, replace, name, lang, options, body] of statement.matchAll(/^CREATE (OR REPLACE )?FUNCTION ([\w.]+)\([^]*?\s+LANGUAGE (\w+)(.*?) AS \$\$([^]*?)\$\$;/gm)) {
        const key = qualified(name);
        lineage(functions.has(key) === !!replace);
        functions.set(key, `fn:${key}:${lang}:${Number(options.includes("SECURITY DEFINER"))}:${options.includes("STABLE") ? "s" : "v"}:${options.includes("SET search_path") ? "search_path=pg_catalog, pg_temp" : ""}:${body}`);
      }
      for (const [, name, when, events, table, clauses, fn] of statement.matchAll(/^CREATE (?:CONSTRAINT )?TRIGGER (\w+)\s+(BEFORE|AFTER)\s+([^;]*?)\s+ON\s+([\w.]+)\s+([^;]*?)EXECUTE FUNCTION ([\w.]+)\(/gm)) {
        const type = 1 | (when === "BEFORE" ? 2 : 0) | (events.includes("INSERT") ? 4 : 0) |
          (events.includes("DELETE") ? 8 : 0) | (events.includes("UPDATE") ? 16 : 0);
        const column = /UPDATE OF (\w+)/.exec(events)?.[1];
        objects.push(`t:${qualified(table)}:${name}:${qualified(fn)}:O:${type}:${Number(clauses.includes("INITIALLY DEFERRED"))}:${Number(clauses.includes("WHEN ("))}${column ? `:${column}` : ""}`);
      }
    }
  }
  objects.push(...functions.values());
  return commissionNet;
}

function migrationState(chains, rows, catalog, complete) {
  const pending = [];
  let commissionNet;
  const functions = new Map();
  const expected = [];
  const indexes = [];
  const upstream = rows[0]?.length ?? 0;
  lineage(!rows[1] || upstream === chains[0].files.length);
  lineage(catalog.drizzle === !!rows[0] && catalog.partner === !!rows[1]);
  lineage(catalog.gist === (upstream >= 2) && catalog.exclusion === catalog.gist);
  for (const [i, { files, tables }] of chains.entries()) {
    const applied = rows[i] ?? [];
    lineage(rows[i] === null || applied.length > 0);
    assertJournal(files, applied, complete);
    if (applied.length < files.length) pending.push(i);
    const view = expectedObjects(files, applied.length, tables, expected, indexes, catalog.partner_fks);
    if (view) {
      lineage(i === 1);
      commissionNet = view;
    }
  }
  assertIndexDefinitions(indexes, catalog.indexes);
  const actual = catalog.objects.toSorted();
  expected.sort();
  lineage(actual.length === expected.length && actual.every((name, i) => expected[i] === name));
  return { pending, commissionNet };
}

export function assertMigrationState(chains, rows, catalog, complete = false) {
  return migrationState(chains, rows, catalog, complete).pending;
}

async function checkState(sql, chains, complete = false) {
  const [catalog] = await sql`
    SELECT to_regnamespace('drizzle') IS NOT NULL AS drizzle,
      to_regnamespace('partner') IS NOT NULL AS partner,
      to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS native_journal,
      to_regclass('drizzle.partner_migrations') IS NOT NULL AS partner_journal,
      (SELECT count(*)::int FROM pg_class WHERE relnamespace=to_regnamespace('drizzle')) AS journal_objects,
      NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN
        ('public','information_schema','pg_catalog','pg_toast','drizzle','partner','refref_guard')
        AND nspname !~ '^pg_(toast_)?temp_[0-9]+$') AND NOT EXISTS (
        SELECT FROM pg_namespace WHERE nspname IN ('partner','drizzle') AND nspowner<>current_user::regrole
      ) AS known_schemas,
      NOT EXISTS (SELECT FROM pg_extension WHERE extname NOT IN ('plpgsql','btree_gist')) AS known_extensions,
      NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='drizzle' AND (c.relowner=current_user::regrole AND (
          (c.relname IN ('__drizzle_migrations','partner_migrations') AND c.relkind='r'
            AND NOT c.relhassubclass AND NOT c.relrowsecurity AND NOT c.relhastriggers AND NOT c.relhasrules
            AND pg_get_serial_sequence('drizzle.'||c.relname,'id')='drizzle.'||c.relname||'_id_seq'
            AND (SELECT array_agg(a.attname::text||':'||format_type(a.atttypid,a.atttypmod) ORDER BY a.attnum)
              FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped)
              =ARRAY['id:integer','hash:text','created_at:bigint']
            AND EXISTS (SELECT FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary
              AND i.indisvalid AND i.indnkeyatts=1 AND i.indkey[0]=1)) OR
          (c.relname IN ('__drizzle_migrations_id_seq','partner_migrations_id_seq') AND c.relkind='S') OR
          (c.relname IN ('__drizzle_migrations_pkey','partner_migrations_pkey') AND c.relkind='i'))) IS NOT TRUE) AS known_journal,
      NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('public','partner') AND (
          c.relowner<>current_user::regrole OR c.relrowsecurity OR c.relpersistence<>'p' OR
          c.relhasrules<>(n.nspname='partner' AND c.relname='commission_net' AND c.relkind='v' AND c.reloptions IS NULL)
        )) AS known_relations,
      (SELECT jsonb_object_agg(c.relname||':'||k.conname,pg_get_constraintdef(k.oid))
        FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
        WHERE c.relnamespace=to_regnamespace('partner') AND k.contype='f' AND k.convalidated) AS partner_fks,
      NOT EXISTS (SELECT FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
        WHERE n.nspname IN ('public','partner','drizzle') AND typtype IN ('d','e','r','m')) AS known_types,
      NOT EXISTS (SELECT FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','partner')
          AND (t.tgenabled<>'O' OR (NOT t.tgisinternal AND t.tgdeferrable<>t.tginitdeferred))) AS enabled,
      EXISTS (SELECT FROM pg_extension WHERE extname='btree_gist' AND extnamespace='public'::regnamespace) AS gist,
      EXISTS (SELECT FROM pg_constraint k JOIN pg_index i ON i.indexrelid=k.conindid
        WHERE k.conname='program_enrollment_no_overlap' AND k.conrelid=to_regclass('public.program_enrollment')
          AND k.contype='x' AND k.convalidated AND i.indisvalid AND i.indisready AND i.indislive) AS exclusion`;
  lineage(catalog.known_schemas && catalog.known_extensions && catalog.known_journal &&
    catalog.known_relations && catalog.known_types && catalog.enabled);
  lineage(catalog.journal_objects === 3 * (Number(catalog.native_journal) + Number(catalog.partner_journal)));
  const rows = [
    catalog.native_journal ? await sql`SELECT hash,created_at FROM ONLY drizzle.__drizzle_migrations ORDER BY id LIMIT ${chains[0].files.length + 1}` : null,
    catalog.partner_journal ? await sql`SELECT hash,created_at FROM ONLY drizzle.partner_migrations ORDER BY id LIMIT ${chains[1].files.length + 1}` : null,
  ];
  catalog.indexes = await sql`
    SELECT pg_get_indexdef(i.indexrelid) AS definition,
      i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AS valid
    FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','partner')
      AND NOT EXISTS (SELECT FROM pg_constraint k WHERE k.conindid=i.indexrelid AND k.contype IN ('p','u','x'))`;
  const objects = await sql`
    WITH relations AS (
      SELECT c.oid,c.relkind,n.nspname||'.'||c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','partner') AND c.relkind NOT IN ('i','I')
    )
    SELECT relkind::text||':'||name AS name FROM relations
    UNION ALL SELECT concat_ws(':','rule',r.name,w.rulename,w.ev_type,w.ev_enabled,w.is_instead::int)
      FROM relations r JOIN pg_rewrite w ON w.ev_class=r.oid
    UNION ALL SELECT concat_ws(':','c',r.name,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull::int)
      FROM relations r JOIN pg_attribute a ON a.attrelid=r.oid
      WHERE r.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
    UNION ALL SELECT concat_ws(':',k.contype,r.name,k.conname)
      FROM relations r JOIN pg_constraint k ON k.conrelid=r.oid
      WHERE k.contype IN ('p','u','f','c') AND k.convalidated
    UNION ALL SELECT concat_ws(':','fn',n.nspname||'.'||p.proname,l.lanname,p.prosecdef::int,p.provolatile,
      coalesce(array_to_string(p.proconfig,','),''),p.prosrc)
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
      WHERE n.nspname IN ('public','partner','drizzle') AND NOT EXISTS (
        SELECT FROM pg_depend WHERE classid='pg_proc'::regclass AND objid=p.oid AND deptype='e')
    UNION ALL SELECT concat_ws(':','t',r.name,t.tgname,n.nspname||'.'||p.proname,t.tgenabled,t.tgtype,
      t.tginitdeferred::int,(t.tgqual IS NOT NULL)::int,a.attname)
      FROM pg_trigger t JOIN relations r ON r.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
      JOIN pg_namespace n ON n.oid=p.pronamespace
      LEFT JOIN pg_attribute a ON a.attrelid=t.tgrelid AND a.attnum=ANY(t.tgattr)
      WHERE NOT t.tgisinternal`;
  catalog.objects = objects.map(({ name }) => name);
  const { pending, commissionNet } = migrationState(chains, rows, catalog, complete);
  if (commissionNet) {
    // Deparse the checked-in SELECT with this same PG16 parser. Never run
    // the query or trust a replacement view just because it has a _RETURN.
    await sql.unsafe(`CREATE TEMP VIEW expected_commission_net AS ${commissionNet}`);
    const [view] = await sql`
      SELECT pg_get_viewdef('partner.commission_net'::regclass) =
        pg_get_viewdef('pg_temp.expected_commission_net'::regclass) AS matches`;
    lineage(view.matches);
    await sql`DROP VIEW pg_temp.expected_commission_net`;
  }
  return pending;
}

export async function migratePrivate(url) {
  if (typeof url !== "string" || !/^postgres:\/\/refref_migrator:[0-9a-f]{64}@database:5432\/refref$/.test(url)) {
    throw new Error("Invalid private migration target");
  }
  return migrateChecked(url, process.env.REFREF_INSTALLATION_ID, "refref", "refref_migrator");
}

export function testMigrationUrl(server, database) {
  if (typeof server !== "string" || !/^postgres:\/\/refref_test:[a-f0-9]{64}@127\.0\.0\.1:5432\/refref_test$/.test(server) ||
      typeof database !== "string" || database.length > 63 ||
      !/^refref_test_(?:run_[a-f0-9]{20}_[a-z0-9_]+|template_[a-f0-9]{20}_[a-f0-9]{12})$/.test(database)) {
    throw new Error("Invalid test migration target");
  }
  return `${server.slice(0, -"refref_test".length)}${database}`;
}

export async function verifyTestServer(admin, expected) {
  const [server] = await admin`
    SELECT current_database()='refref_test' AND current_user='refref_test'
      AND session_user=current_user AND inet_server_addr()='127.0.0.1'::inet
      AND inet_server_port()=5432 AND current_setting('server_version_num')::int / 10000=16
      AND current_setting('fsync')='off' AND current_setting('full_page_writes')='off'
      AND (SELECT marker::text FROM refref_guard.installation)=${expected}
      AND rolcreatedb AND NOT (rolsuper OR rolcreaterole OR rolreplication OR rolbypassrls) AS valid
    FROM pg_roles WHERE rolname=current_user`;
  if (!server?.valid) throw new Error("Wrong test server, role, durability or installation marker.");
}

// The test marker lives only in the runner base, never in the template or a clone.
export async function migrateTestDatabase(database, oid, requireComplete = false) {
  const server = process.env.TEST_DATABASE_URL;
  const url = testMigrationUrl(server, database);
  if (!/^[1-9]\d*$/.test(oid)) throw new Error("Invalid test database OID");
  return migrateChecked(url, process.env.REFREF_TEST_MARKER, database, "refref_test", { server, oid, requireComplete });
}

async function migrateChecked(url, marker, database, role, testTarget) {
  const local = role === "local_migrator";
  if ((!local && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(marker ?? "")) ||
      Object.keys(process.env).some((key) => /^PG[A-Z]/.test(key))) {
    throw new Error("Missing installation marker or inherited PostgreSQL settings");
  }
  const tables = migrationSources();
  const [{ default: postgres }, { drizzle }, { migrate }, { readMigrationFiles }] = await Promise.all([
    import("postgres"), import("drizzle-orm/postgres-js"),
    import("drizzle-orm/postgres-js/migrator"), import("drizzle-orm/migrator"),
  ]);
  const chains = migrationChains.map((config, index) => {
    const files = readMigrationFiles(config);
    assertJournal(files, [], false);
    return { files, tables: tables[index] };
  });
  const options = { max: 1, connect_timeout: 5, max_lifetime: null, onnotice() {} };
  const testing = role === "refref_test";
  if (testing) {
    const admin = postgres(testTarget.server, options);
    try {
      await verifyTestServer(admin, marker);
    } finally {
      await admin.end();
    }
  }
  const sql = postgres(url, options);
  try {
    // Pin the entire run, not just individual DDL statements. A lost session
    // must abort, never reconnect on a pool slot without the advisory lock.
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_lock(hashtextextended('refref:migrate', 0))`;
      const owner = local ? tx`
          inet_server_addr()='127.0.0.1'::inet AND inet_client_addr()='127.0.0.1'::inet
          AND current_setting('listen_addresses')='127.0.0.1' AND current_setting('synchronous_commit')='on'
          AND EXISTS (SELECT FROM pg_roles a WHERE a.rolname='local_app'
            AND NOT (a.rolsuper OR a.rolcreatedb OR a.rolcreaterole OR a.rolreplication OR a.rolbypassrls)
            AND NOT pg_has_role(a.oid, r.oid, 'MEMBER'))`
        : tx`(SELECT marker::text FROM refref_guard.installation)=${marker}`;
      const installation = testing ? tx`
          inet_server_addr()='127.0.0.1'::inet AND inet_server_port()=5432 AND d.oid::text=${testTarget.oid}
          AND current_setting('fsync')='off' AND current_setting('full_page_writes')='off' AND rolcreatedb`
        : tx`
          current_setting('fsync')='on' AND current_setting('full_page_writes')='on' AND NOT rolcreatedb
          AND (${owner}) AND (SELECT nspowner FROM pg_namespace WHERE nspname='public')=r.oid`;
      const [target] = await tx`
        SELECT current_database()=${database} AND current_user=${role}
          AND session_user=current_user AND current_schema()='public'
          AND current_setting('server_version_num')::int / 10000 = 16
          AND d.datdba=r.oid AND NOT (rolsuper OR rolcreaterole OR rolreplication OR rolbypassrls)
          AND (${installation}) AS valid
        FROM pg_roles r JOIN pg_database d ON d.datname=current_database() WHERE rolname=current_user`;
      if (!target?.valid) throw new Error("Wrong PostgreSQL installation or database owner");
      const pending = await checkState(tx, chains, testTarget?.requireComplete);
      if (!pending.length) return;
      // Drizzle's postgres-js migrator opens a transaction of its own. Inside
      // postgres.js begin(), the corresponding operation is a savepoint.
      const db = drizzle(Object.assign(tx, { options: sql.options, begin: (fn) => tx.savepoint(fn) }));
      for (const index of pending) {
        await migrate(db, migrationChains[index]);
        const remaining = await checkState(tx, chains, index === migrationChains.length - 1);
        lineage(!remaining.includes(index));
      }
    });
  } finally {
    // Closing this single session releases its lock even after rollback.
    await sql.end();
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--local") {
    const url = process.env.DATABASE_URL;
    if (process.env.NODE_ENV === "production" ||
        !/^postgres(?:ql)?:\/\/local_migrator:[a-f0-9]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/local_source$/.test(url ?? "")) {
      throw new Error("Expected the standalone loopback development database");
    }
    return migrateChecked(url, undefined, "local_source", "local_migrator");
  }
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
  main().catch(error => {
    if (error instanceof MigrationSourceError) console.error(error.message);
    console.error("Migration refused or failed; application startup blocked.");
    process.exitCode = 1;
  });
}
