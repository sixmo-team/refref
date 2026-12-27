import type { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { catalogDigest, extract } from '../src/transfer/preflight.js';

type Runner = Awaited<ReturnType<typeof startPostgres>>;

// Only the freshly allocated, owned clone can receive fixture DDL. No input
// URLs or live clients; never call the legacy wrapper, seed, push or reset.
export async function legacyFixture(runner: Runner, name: string, count: 3 | 4 | 8, pushed = false) {
  const base = extract('B'), fork = extract('F');
  if ((pushed && count !== 3) || !base.steps.every((s, i) => s.blob === fork.steps[i]?.blob &&
    s.snapshot === fork.steps[i]?.snapshot && s.when === fork.steps[i]?.when)) throw new Error('Unverified prefix');
  await runner.createDatabase(name);
  const sql = runner.connect(name);
  const catalogs: Record<string, string> = {};
  if (!pushed) {
    await sql`CREATE SCHEMA drizzle`;
    await sql`CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)`;
  }
  for (const [i, step] of fork.steps.slice(0, count).entries()) {
    await sql.begin(async tx => {
      for (const statement of step.sql.split('--> statement-breakpoint')) {
        if (statement.trim()) await tx.unsafe(statement);
      }
      if (!pushed) await tx`INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES (${step.hash},${step.when})`;
    });
    if (i >= 2) catalogs[i === 2 ? 'B' : i === 7 ? 'F' : `F:${i + 1}`] = await catalogDigest(sql);
  }
  return { sql, catalogs };
}
