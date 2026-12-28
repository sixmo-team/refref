import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { DBType } from '@refref/coredb';

// SHA-256 over the exact `git ls-tree -r <sha> <paths>` records. Includes
// every SQL and snapshot, not just the head schema or the journal labels.
const roots = {
  B: { sha: '81af934fec3b20990a4d9af7ed472d0d14d73a82', tree: '142313c3ee19de613c0d96af613bd445364a80125d27623ad53da44b62acdd94' },
  F: { sha: '3c7a0d0a451d11775af01e9c546d1c5fa4b31686', tree: '9cf153c5ee78a1dabd899daaf4322c976593d05a71884fc8db0034da01187645' },
  U: { sha: '3ea17bf7766e6e3a34aa70f9742c40ba4bc64827', tree: '6a6e9e92403cfb23f058c022638bc7b9f2a220850b03283d7ee751b1671297ea' },
};
type Root = keyof typeof roots;
const folder = 'packages/coredb/drizzle';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const fingerprint = /^[0-9a-f]{64}$/;
function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unverified transfer input');
}

export type Table = { columns: Record<string, { type: string; primaryKey: boolean; notNull: boolean }> };
type Entry = { idx: number; tag: string; when: number };

// Preflight also runs before workspace dependencies are admitted.
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function document(text: string) {
  const value: unknown = JSON.parse(text);
  requireProof(record(value));
  return value;
}
function strings(value: unknown): value is Record<string, string> {
  return record(value) && Object.values(value).every(item => typeof item === 'string');
}
function journalEntries(text: string): Entry[] {
  const { entries } = document(text);
  requireProof(Array.isArray(entries) && entries.every((item: unknown): item is Entry =>
    record(item) && typeof item.idx === 'number' && typeof item.when === 'number' && typeof item.tag === 'string'));
  return entries;
}
function snapshotTables(value: unknown): value is Record<string, Table> {
  return record(value) && Object.values(value).every(table => record(table) && record(table.columns) &&
    Object.values(table.columns).every(column => record(column) && typeof column.type === 'string' &&
      typeof column.primaryKey === 'boolean' && typeof column.notNull === 'boolean'));
}

type Chain = {
  sha: string; tree: string; files: Record<string, string>; blobs: Record<string, string>;
  steps: { tag: string; when: number; sql: string; hash: string; blob: string; snapshot: string; tables: Record<string, Table> }[];
};
export function validateFiles(root: Root, files: Record<string, string>): Chain {
  requireProof(Object.hasOwn(roots, root));
  const blobs: Record<string, string> = {};
  const tree = digest(Object.keys(files).sort().map(path => {
    const text = files[path]!;
    const blob = createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
    blobs[path] = blob;
    return `100644 blob ${blob}\t${path}\n`;
  }).join(''));
  requireProof(tree === roots[root].tree);
  const entries = journalEntries(files[`${folder}/meta/_journal.json`]!);
  const steps = entries.map(({ idx, tag, when }, i) => {
    const path = `${folder}/${tag}.sql`;
    const snapshot = `${folder}/meta/${tag.slice(0, 4)}_snapshot.json`;
    const sql = files[path]!;
    const { tables } = document(files[snapshot]!);
    requireProof(snapshotTables(tables) && idx === i && when > (entries[i - 1]?.when ?? 0));
    return { tag, when, sql, hash: digest(sql), blob: blobs[path]!, snapshot: blobs[snapshot]!, tables };
  });
  return { ...roots[root], files, blobs, steps };
}

export function extract(root: Root) {
  requireProof(Object.hasOwn(roots, root));
  const paths = root === 'U' ? [] : ['packages/coredb/src/schema.ts', 'packages/coredb/drizzle.config.ts',
    root === 'B' ? 'docker-compose.yml' : 'infra/migrate.mjs'];
  const cwd = new URL('../../../../', import.meta.url);
  if (existsSync(new URL('.git', cwd))) {
    // Use reviewed objects, not mutable checkout files or a sibling export.
    const git = (...args: string[]) => execFileSync('git', ['--no-replace-objects', ...args], {
      cwd, encoding: 'utf8', maxBuffer: 8 << 20,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
    });
    const tree = git('ls-tree', '-r', roots[root].sha, '--', folder, ...paths);
    requireProof(digest(tree) === roots[root].tree);
    const files: Record<string, string> = {};
    for (const row of tree.trimEnd().split('\n')) {
      const [entry, path] = row.split('\t');
      files[path!] = git('cat-file', 'blob', entry!.split(' ')[2]!);
    }
    return validateFiles(root, files);
  }
  // Git-free exports must still prove every file before any database read.
  const base = fileURLToPath(new URL(`../../../../../inputs/${root}/`, import.meta.url));
  for (const dir of [folder, `${folder}/meta`]) {
    requireProof(realpathSync(base + dir) === base + dir);
    for (const name of readdirSync(base + dir)) {
      if (`${dir}/${name}` !== `${folder}/meta`) paths.push(`${dir}/${name}`);
    }
  }
  const files: Record<string, string> = {};
  for (const path of paths) {
    requireProof(realpathSync(base + path) === base + path && lstatSync(base + path).isFile());
    files[path] = readFileSync(base + path, 'utf8');
  }
  return validateFiles(root, files);
}

type Journal = { hash: string; created_at: string }[];
type Catalogs = Record<string, string>;
function matches(rows: Journal, steps: { when: number; hash: string }[]) {
  return rows.length === steps.length && rows.every((row, i) =>
    row.hash === steps[i]!.hash && row.created_at === String(steps[i]!.when));
}

export type Recovery = {
  purpose: 'recovery-copy'; stage: string; sourceMarker: string; copyMarker: string;
  archiveRef: string; availableBytes: string; requiredBytes: string;
  stages: { stage: string; schema: string; data: string }[];
};

// A projection may be copied into an independently migrated, *empty* B.
// A partial F requires an exact separate restore, not row replays or patches.
export function parseRecovery(bytes: Buffer, approved: string): Recovery {
  requireProof(createHash('sha256').update(bytes).digest('hex') === approved);
  const plan = document(bytes.toString('utf8'));
  requireProof(Buffer.from(JSON.stringify(plan)).equals(bytes));
  validateRecovery(plan);
  return plan;
}

function validateRecovery(plan: Record<string, unknown>): asserts plan is Recovery {
  requireProof(plan.purpose === 'recovery-copy' && typeof plan.stage === 'string');
  const path = ['B', 'F:4', 'F:5', 'F:6', 'F:7', 'F'];
  const first = path.indexOf(plan.stage === 'B_PUSH' ? 'B' : plan.stage);
  const marker = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  requireProof(first >= 0 && first < path.length - 1 &&
    typeof plan.sourceMarker === 'string' && marker.test(plan.sourceMarker) &&
    typeof plan.copyMarker === 'string' && marker.test(plan.copyMarker) && plan.sourceMarker !== plan.copyMarker &&
    typeof plan.archiveRef === 'string' && plan.archiveRef.trim() &&
    typeof plan.requiredBytes === 'string' && /^[1-9]\d*$/.test(plan.requiredBytes) &&
    typeof plan.availableBytes === 'string' && /^[1-9]\d*$/.test(plan.availableBytes) &&
    BigInt(plan.availableBytes) >= BigInt(plan.requiredBytes) &&
    Array.isArray(plan.stages) && plan.stages.length === path.length - first &&
    plan.stages.every((entry: unknown, i) => record(entry) && entry.stage === path[first + i] &&
      typeof entry.schema === 'string' && fingerprint.test(entry.schema) &&
      typeof entry.data === 'string' && fingerprint.test(entry.data)));
}

export function admitRecovery() {
  const path = 'transfer/recovery.json';
  const hash = admittedReport().artifacts[path];
  requireProof(hash);
  return parseRecovery(readFileSync(`/admission/${path}`), hash);
}

export function baseProjection(tables: Record<string, Table>) {
  const names = ['user', 'account', 'apikey', 'session', 'verification', 'org', 'org_user', 'product',
    'invitation', 'product_secret', 'product_user', 'participant', 'program', 'program_user', 'refcode',
    'reflink', 'referral', 'event_definition', 'event', 'reward_rule', 'reward'].map(name => `public.${name}`);
  requireProof(names.length === Object.keys(tables).length && names.every(name => tables[name]?.columns.id?.primaryKey)
    && tables['public.apikey']?.columns.user_id);
  return names;
}

// A push is a candidate for forensic recovery only. No journal is created.
export function classify(fork: Chain, journal: Journal | null, schema: string, references: Catalogs) {
  if (fork.sha !== roots.F.sha || !fingerprint.test(schema)) return 'UNKNOWN';
  if (journal === null) return schema === references.B ? 'B_PUSH' : 'UNKNOWN';
  const n = journal.length;
  if (n < 3 || !matches(journal, fork.steps.slice(0, n))) return 'UNKNOWN';
  const stage = n === 3 ? 'B' : n === fork.steps.length ? 'F' : `F:${n}`;
  return schema === references[stage] ? stage : 'UNKNOWN';
}

export type Sql = DBType['$client'];
export type Tx = Parameters<Parameters<Sql['begin']>[1]>[0];
// Digest deparsed PostgreSQL 16 definitions, not OIDs or physical column
// positions (push and ALTER can produce different attnums). Internal FK
// trigger names contain OIDs; record their state without those names.
async function catalog(tx: Tx) {
  const rows = await tx<{ item: string }[]>`
    WITH ns AS (SELECT oid,nspname FROM pg_namespace WHERE nspname NOT IN
      ('pg_catalog','information_schema','pg_toast','drizzle','refref_guard') AND nspname !~ '^pg_(toast_)?temp_[0-9]+$'),
    rel AS (SELECT c.*,n.nspname FROM pg_class c JOIN ns n ON n.oid=c.relnamespace),
    items AS (
      SELECT jsonb_build_array('schema',nspname) v FROM ns
      UNION ALL SELECT jsonb_build_array('extension',extname,extversion) FROM pg_extension
      UNION ALL SELECT jsonb_build_array('relation',nspname,relname,relkind,relpersistence,relrowsecurity,relforcerowsecurity)
        FROM rel
      UNION ALL SELECT jsonb_build_array('view',nspname,relname,pg_get_viewdef(oid)) FROM rel WHERE relkind IN ('v','m')
      UNION ALL SELECT jsonb_build_array('column',r.nspname,r.relname,a.attname,format_type(a.atttypid,a.atttypmod),
        a.attnotnull,a.attidentity,a.attgenerated,a.attcollation::regcollation::text,pg_get_expr(d.adbin,d.adrelid))
        FROM rel r JOIN pg_attribute a ON a.attrelid=r.oid LEFT JOIN pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
        WHERE a.attnum>0 AND NOT a.attisdropped
      UNION ALL SELECT jsonb_build_array('constraint',conrelid::regclass::text,conname,convalidated,pg_get_constraintdef(c.oid))
        FROM pg_constraint c JOIN ns n ON n.oid=c.connamespace
      UNION ALL SELECT jsonb_build_array('index',pg_get_indexdef(i.indexrelid),i.indisvalid,i.indisready,i.indislive)
        FROM pg_index i JOIN rel r ON r.oid=i.indrelid
      UNION ALL SELECT jsonb_build_array('trigger',r.nspname,r.relname,t.tgenabled,
        CASE WHEN t.tgisinternal THEN t.tgfoid::regproc::text ELSE pg_get_triggerdef(t.oid) END)
        FROM pg_trigger t JOIN rel r ON r.oid=t.tgrelid
      UNION ALL SELECT jsonb_build_array('function',pg_get_functiondef(p.oid)) FROM pg_proc p JOIN ns n ON n.oid=p.pronamespace
        WHERE NOT EXISTS (SELECT FROM pg_depend WHERE classid='pg_proc'::regclass AND objid=p.oid AND deptype='e')
      UNION ALL SELECT jsonb_build_array('type',nspname,typname,typtype) FROM pg_type JOIN ns ON ns.oid=typnamespace
      UNION ALL SELECT jsonb_build_array('policy',to_jsonb(p)) FROM pg_policies p JOIN ns ON ns.nspname=p.schemaname
    ) SELECT v::text AS item FROM items ORDER BY v::text COLLATE "C"`;
  return digest(rows.map(row => row.item).join('\n'));
}

export async function readOnly<T>(sql: Sql, work: (tx: Tx) => Promise<T>) {
  return sql.begin('isolation level repeatable read read only', async tx => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await tx`SET LOCAL row_security = off`;
    await tx`SET LOCAL statement_timeout = '30s'`;
    return work(tx);
  });
}

// Generate reference fingerprints on separately provisioned disposable
// fixtures, never by trusting the inspected database as its own reference.
export const catalogDigest = (sql: Sql) => readOnly(sql, catalog);

export type Evidence = {
  sourceDigest?: string;
  catalogs: Catalogs;
  sourceMarker: string;
  targetMarker: string;
  partnerSteps?: { when: number; hash: string }[];
  availableBytes?: string;
  requiredBytes?: string;
};

type TimeSource = {
  sourceMarker: string; sourceCatalog: string; cluster: string; database: string; checkpoint: string;
};
type Observation = { id: string; utc: string; local: string };
type TimeBasis = TimeSource & { zone: string; observations: Observation[] };

// Synthetic 2025 rehearsal: sample both sides of every offset change (or
// winter/summer controls), plus adjacent microseconds away from a boundary.
// Date only handles whole seconds; keep all six fractional digits as text.
function probes(zone: string) {
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const local = (second: number) => {
    const p = Object.fromEntries(clock.formatToParts(second * 1000).map(part => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  };
  const offset = (second: number) => Date.parse(`${local(second)}Z`) / 1000 - second;
  const start = Date.UTC(2025, 0, 1) / 1000, summer = Date.UTC(2025, 6, 1, 12) / 1000;
  const changes: number[] = [];
  let previous = offset(start);
  for (let day = start + 86400; day <= Date.UTC(2026, 0, 1) / 1000; day += 86400) {
    const current = offset(day);
    if (previous !== current) {
      let lo = day - 86400, hi = day;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (offset(mid) === previous) lo = mid;
        else hi = mid;
      }
      changes.push(hi);
      previous = current;
    }
  }
  if (!changes.length) changes.push(start + 43200, summer);
  const rows: Observation[] = [];
  function sample(second: number, fraction: string) {
    const utc = new Date(second * 1000).toISOString().slice(0, 19);
    rows.push({ id: `p09-time-${rows.length}`, utc: `${utc}.${fraction}Z`, local: `${local(second)}.${fraction}` });
  }
  for (const change of changes) {
    sample(change - 1, '999999');
    sample(change, '000000');
  }
  sample(summer, '123456');
  sample(summer, '123457');
  return rows;
}

// The report digest covers the complete canonical document, not two
// detached claims. Never treat a parsed document as authority on its own.
export function parseTimeBasis(bytes: Buffer, approved: string): TimeBasis {
  requireProof(createHash('sha256').update(bytes).digest('hex') === approved);
  const { sourceMarker, sourceCatalog, cluster, database, checkpoint, zone } = document(bytes.toString('utf8'));
  requireProof(typeof sourceMarker === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sourceMarker) &&
    typeof sourceCatalog === 'string' && fingerprint.test(sourceCatalog) &&
    typeof cluster === 'string' && /^[1-9]\d*$/.test(cluster) && typeof database === 'string' && /^[1-9]\d*$/.test(database) &&
    typeof checkpoint === 'string' && /^\d+:\d+:(?:\d+(?:,\d+)*)?$/.test(checkpoint) &&
    typeof zone === 'string' && /^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone));
  const proof = { sourceMarker, sourceCatalog, cluster, database, checkpoint, zone, observations: probes(zone) };
  requireProof(Buffer.from(JSON.stringify(proof)).equals(bytes));
  return proof;
}

export function measureZone(tx: Tx, zone: string, controls: Observation[]) {
  return tx<Observation[]>`
    SELECT sample.id, to_char(sample.utc::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS utc,
      to_char(sample.utc::timestamptz AT TIME ZONE z.name,'YYYY-MM-DD"T"HH24:MI:SS.US') AS local
    FROM jsonb_to_recordset(${JSON.stringify(controls)}::text::jsonb) AS sample(id text,utc text)
    JOIN pg_timezone_names z ON z.name=${zone}
    ORDER BY length(sample.id), sample.id COLLATE "C"`;
}

export function confirmedZone(proof: TimeBasis, source: TimeSource, measured: Observation[]) {
  return proof.sourceMarker === source.sourceMarker && proof.sourceCatalog === source.sourceCatalog &&
    proof.cluster === source.cluster && proof.database === source.database && proof.checkpoint === source.checkpoint &&
    measured.length === proof.observations.length && measured.every(({ id, utc, local }, i) => {
      const expected = proof.observations[i]!;
      return id === expected.id && utc === expected.utc && local === expected.local;
    }) ? proof.zone : null;
}

// A plain evidence.json, including a copy of the exact measurements, cannot
// grant TIME_BASIS. Only this process's independent admission can bind it.
const admitted = new WeakMap<Evidence, TimeBasis>();
function readReport() {
  const { inputs, artifacts } = document(readFileSync('/admission/report.json', 'utf8'));
  requireProof(strings(inputs) && strings(artifacts));
  return { inputs, artifacts };
}
function admittedReport() {
  const root = '/run/refref-source';
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map(line => line.split(' '))
    .filter(row => row[4] === root || row[4]?.startsWith(`${root}/`));
  requireProof(mounts.some(row => row[4] === root) && mounts.every(row => row[5]!.split(',').includes('ro')));
  execFileSync('/opt/refref/bin/node', ['/opt/refref/scripts/supply.mjs'], {
    cwd: root, env: {}, stdio: 'ignore',
  });
  const installed = new URL('../../', import.meta.url);
  const main = 'scripts/transfer/main.ts';
  requireProof(process.argv[1] === fileURLToPath(new URL(main, installed)));
  for (const file of [main, 'src/transfer/preflight.ts']) {
    const approved = readFileSync(`${root}/packages/referral/${file}`);
    requireProof(approved.equals(readFileSync(new URL(file, installed))));
  }
  return readReport();
}

// Baseline plus guards through 0005_wallet_exposure. Read one extra row
// from the target so an unknown successor cannot match a valid prefix.
const partnerStepCount = 6;
// The target's own journal and a matching operator declaration are not
// sufficient. Its SQL must also belong to the independently admitted tree.
export function validatePartnerSteps(steps: NonNullable<Evidence['partnerSteps']>, entries: Entry[], inputs: Record<string, string>) {
  requireProof(steps.length === partnerStepCount && entries.length === steps.length && entries.every(({ idx, when, tag }, i) => {
    const step = steps[i];
    return step && idx === i && step.when === when && /^\d{4}_[a-z_]+$/.test(tag) &&
      fingerprint.test(step.hash) && inputs[`packages/coredb/partner-drizzle/${tag}.sql`] === step.hash;
  }));
}

function validateEvidence(value: Record<string, unknown>): asserts value is Evidence {
  requireProof(!Object.hasOwn(value, 'time') && strings(value.catalogs) &&
    typeof value.sourceMarker === 'string' && typeof value.targetMarker === 'string' &&
    (value.sourceDigest === undefined || typeof value.sourceDigest === 'string') &&
    (value.availableBytes === undefined || typeof value.availableBytes === 'string') &&
    (value.requiredBytes === undefined || typeof value.requiredBytes === 'string') &&
    (value.partnerSteps === undefined || Array.isArray(value.partnerSteps) &&
      value.partnerSteps.every((step: unknown) => record(step) && typeof step.when === 'number' && typeof step.hash === 'string')));
}

export function admitEvidence(): Evidence {
  const path = 'transfer/time-basis.json';
  const { artifacts, inputs } = admittedReport();
  const hash = artifacts[path];
  requireProof(hash);
  const proof = parseTimeBasis(readFileSync(`/admission/${path}`), hash);
  const evidence = document(readFileSync('/run/transfer/evidence.json', 'utf8'));
  validateEvidence(evidence);
  requireProof(evidence.sourceMarker === proof.sourceMarker && evidence.catalogs.F === proof.sourceCatalog);
  if (evidence.partnerSteps) {
    const journal = readFileSync('/run/refref-source/packages/coredb/partner-drizzle/meta/_journal.json', 'utf8');
    validatePartnerSteps(evidence.partnerSteps, journalEntries(journal), inputs);
  }
  admitted.set(evidence, proof);
  return evidence;
}

type Summary = { version: number; checkpoint: string; bytes: string; schema: string; counts: Record<string, string> };
export type Inventory = { source: Summary; target: Summary; stage: string; timeBasis: string | null; blockers: string[] };

export async function inventory(tx: Tx) {
  const [info] = await tx<{
    version: number; checkpoint: string; bytes: string; db: string; cluster: string | null;
    gist: boolean; drizzle: boolean; journal: boolean; marked: boolean; partner: boolean; known: boolean; restricted: boolean;
    journal_objects: number;
  }[]>`
    SELECT current_setting('server_version_num')::int AS version, pg_current_snapshot()::text AS checkpoint,
      pg_database_size(current_database())::text AS bytes,
      (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS db,
      CASE WHEN has_function_privilege('pg_control_system()', 'execute') THEN
        (SELECT system_identifier::text FROM pg_control_system()) END AS cluster,
      EXISTS (SELECT FROM pg_extension WHERE extname='btree_gist') AS gist,
      EXISTS (SELECT FROM pg_namespace WHERE nspname='drizzle') AS drizzle,
      EXISTS (SELECT FROM pg_class WHERE oid=to_regclass('drizzle.__drizzle_migrations') AND relkind='r'
        AND NOT relrowsecurity) AS journal,
      EXISTS (SELECT FROM pg_class WHERE oid=to_regclass('refref_guard.installation') AND relkind='r') AS marked,
      EXISTS (SELECT FROM pg_class WHERE oid=to_regclass('drizzle.partner_migrations') AND relkind='r'
        AND NOT relrowsecurity) AS partner,
      (SELECT count(*)::int FROM pg_class WHERE relnamespace=to_regnamespace('drizzle')) AS journal_objects,
      NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='drizzle'
        AND (c.relpersistence='p' AND (
          (c.relname IN ('__drizzle_migrations','partner_migrations') AND c.relkind='r' AND NOT c.relhassubclass
            AND NOT c.relrowsecurity AND NOT c.relhastriggers AND NOT c.relhasrules
            AND pg_get_serial_sequence('drizzle.'||c.relname,'id')='drizzle.'||c.relname||'_id_seq'
            AND (SELECT array_agg(a.attname::text||':'||format_type(a.atttypid,a.atttypmod) ORDER BY a.attnum)
              FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped)
              =ARRAY['id:integer','hash:text','created_at:bigint']
            AND EXISTS (SELECT FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary
              AND i.indisvalid AND i.indnkeyatts=1 AND i.indkey[0]=1)) OR
          (c.relname IN ('__drizzle_migrations_pkey','partner_migrations_pkey') AND c.relkind='i') OR
          (c.relname IN ('__drizzle_migrations_id_seq','partner_migrations_id_seq') AND c.relkind='S'))) IS NOT TRUE) AS known,
      NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls) AND session_user=current_user
        AND current_setting('transaction_read_only')='on' AS restricted FROM pg_roles WHERE rolname=current_user`;
  requireProof(info);
  const markers = info.marked ? await tx<{ marker: string | null }[]>`SELECT marker::text FROM ONLY refref_guard.installation LIMIT 2` : [];
  const marker = markers.length === 1 ? markers[0]!.marker : null;
  const known = info.known && info.journal_objects === 3 * (Number(info.journal) + Number(info.partner));
  const journal = !known ? [] : info.journal
    ? await tx<Journal>`SELECT hash,created_at::text FROM ONLY drizzle.__drizzle_migrations ORDER BY id LIMIT 9`
    : info.drizzle ? [] : null;
  const schema = await catalog(tx);
  const tables = await tx<{ name: string; space: string }[]>`
    SELECT relname AS name,nspname AS space FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE nspname IN ('public','partner') AND relkind IN ('r','p') ORDER BY 2,1`;
  const summary: Summary = { version: info.version, checkpoint: info.checkpoint, bytes: info.bytes, schema, counts: {} };
  return { info, marker, journal, tables, summary };
}

export async function counts(tx: Tx, db: { tables: { name: string; space: string }[]; summary: Summary }) {
  for (const { name, space } of db.tables) {
    const [row] = await tx`SELECT count(*)::text AS n FROM ${tx(space)}.${tx(name)}`;
    db.summary.counts[`${space}.${name}`] = String(row!.n);
  }
}

// Only a private evidence sink may receive these values. They never enter
// Inventory. PostgreSQL text output avoids rounding decimals or timestamps,
// and keeps SQL NULL distinct from jsonb 'null' and from an absent column.
export type SourceRecord = {
  table: string; id: string; values: Record<string, string | null>;
  columns: Table['columns']; absent: string[];
};
export async function* pages(tx: Tx, table: string, tables: Record<string, Table>, final: Record<string, Table>) {
  requireProof(Object.hasOwn(tables, table) && /^public\.[a-z_]+$/.test(table));
  const { columns } = tables[table]!;
  const absent = Object.keys(final[table]!.columns).filter(k => !Object.hasOwn(columns, k));
  // The SQL identifiers are all from the pinned snapshots, not the operator map.
  const fields = Object.keys(columns).map(k => `"${k}"::text AS "${k}"`).join(',');
  const query = tx.unsafe<Record<string, string | null>[]>(`SELECT ${fields} FROM public."${table.slice(7)}" ORDER BY id COLLATE "C"`);
  for await (const batch of query.cursor(256)) {
    yield batch.map(values => {
      const id = values.id;
      requireProof(id);
      return { table, id, values, columns, absent };
    });
  }
}

// Keep one immutable read snapshot across all dependency groups. Rechecking
// inside this transaction closes the gap between inspect and the first page.
export type SourcePages = (table: string) => AsyncIterable<SourceRecord[]>;
export async function fromAdmittedSource(source: Sql, evidence: Evidence, load: (read: SourcePages) => Promise<void>) {
  const proof = admitted.get(evidence);
  requireProof(proof);
  const fork = extract('F');
  const tables = fork.steps.at(-1)!.tables;
  await readOnly(source, async tx => {
    const db = await inventory(tx);
    requireProof(db.info.cluster === proof.cluster && db.info.db === proof.database && db.info.restricted &&
      db.marker === proof.sourceMarker && db.summary.checkpoint === proof.checkpoint && db.summary.schema === proof.sourceCatalog &&
      classify(fork, db.journal, db.summary.schema, evidence.catalogs) === 'F' && await scan(tx, tables, tables));
    await tx`SET LOCAL DateStyle = 'ISO, YMD'`;
    await tx`SET LOCAL TimeZone = 'UTC'`;
    await load(table => pages(tx, table, tables, tables));
  });
}

export function rehearsalInputs(evidence: Evidence) {
  requireProof(admitted.has(evidence));
  const report = readReport();
  function read(name: string) {
    const path = `transfer/${name}.json`;
    const bytes = readFileSync(`/admission/${path}`);
    const hash = createHash('sha256').update(bytes).digest('hex');
    requireProof(hash === report.artifacts[path]);
    return { bytes, hash };
  }
  const manifest = read('rehearsal');
  const identities = read('identities'), history = read('history'), finance = read('finance');
  requireProof(typeof evidence.sourceDigest === 'string' && fingerprint.test(evidence.sourceDigest));
  const snapshot = digest([evidence.sourceDigest, report.artifacts['transfer/time-basis.json'],
    identities.hash, history.hash, finance.hash].join(':'));
  // The signed document binds the disposable target AND operator decisions.
  // The snapshot intentionally excludes target identity for a second replay.
  requireProof(manifest.bytes.equals(Buffer.from(JSON.stringify({ purpose: 'rehearsal', snapshot, evidence }))));
  return { manifest: manifest.hash, snapshot, identities, history, finance };
}
async function scan(tx: Tx, tables: Record<string, Table>, final: Record<string, Table>,
  receive?: (record: SourceRecord) => Promise<void>) {
  const columns = await tx<{ table_name: string; col: string; kind: string; required: boolean; pk: boolean }[]>`
    SELECT 'public.'||c.relname AS table_name,a.attname AS col,format_type(a.atttypid,a.atttypmod) AS kind,
      a.attnotnull AS required, EXISTS (SELECT FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary
        AND i.indnkeyatts=1 AND i.indkey[0]=a.attnum) AS pk
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped`;
  if (columns.length !== Object.values(tables).reduce((n,t) => n + Object.keys(t.columns).length, 0)) return false;
  for (const row of columns) {
    const field = tables[row.table_name]?.columns[row.col];
    if (!field || field.type.replace(', ', ',') !== row.kind.replace('timestamp without time zone', 'timestamp') ||
      field.notNull !== row.required || field.primaryKey !== row.pk) return false;
  }
  if (receive) {
    await tx`SET LOCAL DateStyle = 'ISO, YMD'`;
    await tx`SET LOCAL TimeZone = 'UTC'`;
    for (const table of Object.keys(tables)) {
      for await (const batch of pages(tx, table, tables, final)) {
        for (const record of batch) await receive(record);
      }
    }
  }
  return true;
}

export async function inspect(source: Sql, target: Sql, evidence?: Evidence,
  receive?: (record: SourceRecord) => Promise<void>): Promise<Inventory> {
  return readOnly(source, async src => source === target
    ? inspectTransactions(src, src, evidence, receive)
    : readOnly(target, dst => inspectTransactions(src, dst, evidence, receive)));
}

// Verification must use the same two read-only snapshots for the inventory,
// receipts and row reconciliation. Both readers use a pg_catalog search path.
export async function inspectTransactions(source: Tx, target: Tx, evidence?: Evidence,
  receive?: (record: SourceRecord) => Promise<void>): Promise<Inventory> {
  const base = extract('B'), fork = extract('F'), upstream = extract('U');
  requireProof(base.steps.every((step, i) => step.blob === fork.steps[i]?.blob && step.snapshot === fork.steps[i].snapshot));
  const refs = evidence?.catalogs ?? {};
  async function inspectSource(tx: Tx) {
    const db = await inventory(tx);
    const stage = db.info.partner ? 'UNKNOWN' : classify(fork, db.journal, db.summary.schema, refs);
    const issues: string[] = [];
    if (stage !== 'F') issues.push('SOURCE_LINEAGE');
    if (stage !== 'UNKNOWN') {
      const tables = fork.steps[(db.journal?.length ?? 3) - 1]!.tables;
      const permitted = db.marker && db.marker === evidence?.sourceMarker && db.info.restricted && db.info.cluster;
      if (Object.keys(tables).length !== db.tables.length || db.tables.some(t => !tables[`${t.space}.${t.name}`]) ||
        !await scan(tx, tables, fork.steps.at(-1)!.tables, permitted ? receive : undefined)) {
        issues.push('SOURCE_SCHEMA');
      } else {
        await counts(tx, db);
        const [risk] = await tx`
          SELECT EXISTS (SELECT FROM public.event e JOIN public.event_definition d ON d.id=e.event_definition_id
            WHERE d.type='purchase' AND e.metadata->>'orderId' IS NOT NULL
            GROUP BY e.product_id,e.event_definition_id,e.metadata->>'orderId' HAVING count(*)>1) AS duplicates,
          EXISTS (SELECT FROM public.reward WHERE amount IS NOT NULL AND
            (currency IS NULL OR currency NOT IN ('USD','EUR','GBP','RUB'))) AS currency,
          EXISTS (SELECT FROM public.participant WHERE external_id IS NOT NULL
            GROUP BY external_id HAVING count(DISTINCT product_id)>1) AS ambiguous`;
        if (risk?.duplicates) issues.push('DUPLICATE_ORDER');
        if (risk?.currency) issues.push('UNKNOWN_CURRENCY');
        if (risk?.ambiguous) issues.push('OWNER_MAPPING_REQUIRED');
      }
    }
    let timeBasis = null;
    const proof = evidence && admitted.get(evidence);
    if (proof && stage === 'F' && !issues.includes('SOURCE_SCHEMA') && db.marker === evidence.sourceMarker &&
        db.info.restricted && db.info.cluster) {
      // The independent calibration is bound to this copy and checkpoint.
      // Cross-check ICU against PostgreSQL without adding synthetic consent
      // records (including ambiguous local DST instants) to the F business data.
      const rows = await measureZone(tx, proof.zone, proof.observations);
      timeBasis = confirmedZone(proof, {
        sourceMarker: db.marker, sourceCatalog: db.summary.schema, cluster: db.info.cluster,
        database: db.info.db, checkpoint: db.summary.checkpoint,
      }, rows);
    }
    if (!timeBasis) issues.push('TIME_BASIS');
    return { ...db, stage, issues, timeBasis };
  }
  async function inspectTarget(tx: Tx) {
    const db = await inventory(tx);
    const valid = db.summary.schema === refs.target && db.info.gist && db.journal && matches(db.journal, upstream.steps);
    if (valid) await counts(tx, db);
    const partner = db.info.partner
      ? await tx<Journal>`SELECT hash,created_at::text FROM ONLY drizzle.partner_migrations ORDER BY id LIMIT ${partnerStepCount + 1}` : [];
    const steps = evidence?.partnerSteps;
    const verifiedPartner = steps?.length === partnerStepCount && steps.every((s, i) => fingerprint.test(s.hash) &&
      Number.isSafeInteger(s.when) && s.when > (steps[i - 1]?.when ?? 0)) && matches(partner, steps);
    return { ...db, valid: Boolean(valid), verifiedPartner };
  }
  const src = await inspectSource(source);
  const dst = await inspectTarget(target);
  const blockers = src.issues;
  if (!dst.valid) blockers.push('TARGET_LINEAGE');
  if (!dst.verifiedPartner || !dst.tables.some(t => t.space === 'partner' && t.name === 'project_policy')) blockers.push('TARGET_PARTNER');
  if (Object.values(dst.summary.counts).some(n => n !== '0')) blockers.push('TARGET_NOT_EMPTY');
  let shared = !!src.info.cluster && src.info.cluster === dst.info.cluster;
  if (!src.info.cluster || !dst.info.cluster) {
    // An unprivileged inspector may still see its own source connection
    // through the destination. This can only add blockers, never admit it.
    const [session] = await source<{ pid: number; started: string | null }[]>`SELECT pid, extract(epoch FROM backend_start)::text AS started
      FROM pg_stat_activity WHERE pid=pg_backend_pid()`;
    if (session?.started) {
      const [visible] = await target<{ same: boolean }[]>`SELECT EXISTS (SELECT FROM pg_stat_activity
        WHERE pid=${session.pid} AND datid::text=${src.info.db}
          AND extract(epoch FROM backend_start)::text=${session.started}) AS same`;
      shared = visible?.same === true;
    }
  }
  if (shared && src.info.db === dst.info.db || src.marker && src.marker === dst.marker)
    blockers.push('SAME_DATABASE');
  // pg_current_snapshot() is cluster-wide: committing a target on the
  // source cluster would invalidate the signed source watermark by itself.
  if (shared) blockers.push('SHARED_CLUSTER');
  if (!evidence || !src.info.cluster || !dst.info.cluster || !src.marker || !dst.marker ||
    src.marker !== evidence.sourceMarker || dst.marker !== evidence.targetMarker) blockers.push('DATABASE_IDENTITY');
  if (![src, dst].every(db => db.info.restricted && Math.trunc(db.summary.version / 10000) === 16)) blockers.push('DATABASE_POLICY');
  const { availableBytes, requiredBytes } = evidence ?? {};
  if (!availableBytes || !requiredBytes || !/^[1-9]\d*$/.test(availableBytes) || !/^[1-9]\d*$/.test(requiredBytes) ||
      BigInt(availableBytes) < BigInt(requiredBytes) || BigInt(requiredBytes) < BigInt(src.summary.bytes)) blockers.push('CAPACITY');
  return { source: src.summary, target: dst.summary, stage: src.stage, timeBasis: src.timeBasis, blockers };
}
