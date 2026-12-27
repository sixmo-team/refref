import type { DBType } from '@refref/coredb';
import { baseProjection, classify, counts, extract, inventory, pages, type Recovery, type Table } from './preflight.js';
import { ensure } from './rehearsal-policy.js';
import { computeSourceDigest } from './verify.js';

type Sql = DBType['$client'];
type Tx = Parameters<Parameters<Sql['begin']>[1]>[0];

// Only the checked-in B snapshot determines identifiers and casts. All
// values travel as parameters, including nullable JSON and exact decimals.
export async function projectBase(source: Tx, copy: Tx, tables: Record<string, Table>) {
  const order = baseProjection(tables);
  for (const name of order) {
    const existing = await copy.unsafe(`SELECT 1 FROM ONLY public."${name.slice(7)}" LIMIT 1`);
    ensure(!existing.length);
  }
  for (const name of order) {
    const fields = Object.entries(tables[name]!.columns);
    const columns = fields.map(([key]) => `"${key}"`).join(',');
    const row = fields.map(([key]) => `"${key}" text`).join(',');
    const values = fields.map(([key, field]) => `"${key}"::${field.type}`).join(',');
    const insert = `INSERT INTO public."${name.slice(7)}" (${columns})
      SELECT ${values} FROM jsonb_to_recordset($1::text::jsonb) AS src(${row})`;
    for await (const batch of pages(source, name, tables, tables)) {
      const written = await copy.unsafe(insert, [JSON.stringify(batch.map(record => record.values))]);
      ensure(written.count === batch.length);
    }
  }
}

// This is an isolated source-recovery operation, not a U migration. The
// archive owner attests the exact pre/postimage of every historical F step.
export async function normalizeFork(source: Sql, copy: Sql, plan: Recovery) {
  const base = extract('B'), fork = extract('F');
  ensure(base.steps.every((step, i) => step.blob === fork.steps[i]?.blob &&
    step.snapshot === fork.steps[i]?.snapshot && step.when === fork.steps[i]?.when));
  const catalogs = Object.fromEntries(plan.stages.map(s => [s.stage, s.schema]));
  const first = fork.steps.length - plan.stages.length;
  async function check(tx: Tx, index: number, original = false) {
    const db = await inventory(tx);
    const expected = plan.stages[index]!;
    const tables = fork.steps[first + index]!.tables;
    ensure(!db.info.partner && db.marker === (original ? plan.sourceMarker : plan.copyMarker) &&
      db.info.cluster && db.info.db && Math.trunc(db.summary.version / 10000) === 16 &&
      classify(fork, db.journal, db.summary.schema, catalogs) === (original ? plan.stage : expected.stage) &&
      db.tables.length === Object.keys(tables).length && db.tables.every(t => tables[`${t.space}.${t.name}`]));
    if (original) ensure(db.info.restricted && BigInt(db.summary.bytes) <= BigInt(plan.requiredBytes));
    await counts(tx, db);
    const data = await computeSourceDigest(name => pages(tx, name, tables, tables), db.summary.counts);
    ensure(data === expected.data);
    return { stage: expected.stage, data, counts: db.summary.counts };
  }
  return source.begin('isolation level repeatable read read only', async src => copy.begin('isolation level serializable', async dst => {
    for (const tx of [src, dst]) {
      await tx`SET LOCAL search_path = pg_catalog`;
      await tx`SET LOCAL TIME ZONE 'UTC'`;
      await tx`SET LOCAL DateStyle = 'ISO, YMD'`;
      await tx`SET LOCAL row_security = off`;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '60s'`;
    }
    const [reader] = await src`SELECT current_user='transfer_reader' AND current_database()='refref_source' AS allowed`;
    const [writer] = await dst`SELECT current_user='transfer_recovery' AND session_user=current_user
      AND current_database()='refref_recovery' AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
      AND pg_try_advisory_xact_lock(735539, 8) AND NOT EXISTS (
        SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'
      ) AS allowed FROM pg_roles WHERE rolname=current_user`;
    ensure(reader?.allowed && writer?.allowed);
    await check(src, 0, true);
    if (plan.stage === 'B_PUSH') {
      // Do not install a journal on the pushed schema. The separate copy must
      // have been built from pinned SQL 0000..0002 before projecting any row.
      const initial = await inventory(dst);
      ensure(initial.marker === plan.copyMarker && !initial.info.partner &&
        classify(fork, initial.journal, initial.summary.schema, catalogs) === 'B');
      await projectBase(src, dst, base.steps.at(-1)!.tables);
    }
    const reports = [await check(dst, 0)];
    for (let i = 1; i < plan.stages.length; i++) {
      const step = fork.steps[first + i]!;
      await dst`SET LOCAL search_path = public, pg_catalog`;
      for (const statement of step.sql.split('--> statement-breakpoint')) {
        if (statement.trim()) await dst.unsafe(statement);
      }
      await dst`SET LOCAL search_path = pg_catalog`;
      await dst`INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES (${step.hash}, ${step.when})`;
      reports.push(await check(dst, i));
    }
    return { original: plan.stage, reports };
  }));
}
