import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { catalogDigest, extract, inspect, measureZone, type Evidence } from '../src/transfer/preflight.js';
import { legacyFixture } from './transfer-source.js';

let cluster: Awaited<ReturnType<typeof startPostgres>>;
let close: (() => Promise<void>) | undefined;
let proof: Evidence;
beforeAll(async () => {
  cluster = await startPostgres();
  close = () => cluster.close();
  const reference = await legacyFixture(cluster, 'reference', 8);
  await cluster.createMigratedDatabase('clean');
  proof = {
    catalogs: { ...reference.catalogs, target: await catalogDigest(cluster.connect('clean')) },
    sourceMarker: '00000000-0000-0000-0000-000000000001', targetMarker: '00000000-0000-0000-0000-000000000002',
  };
});
afterAll(async () => { await close?.(); });

it('noCrossRestore: journal, catalog, DB identity and emptiness are independent', async () => {
  const target = cluster.connect('clean');
  const { sql } = await legacyFixture(cluster, 'fork', 8);
  const report = await inspect(sql, target, proof);
  expect(report.stage).toBe('F');
  expect(report.source.counts['public.user']).toBe('0');
  expect(report.target.counts['public.user']).toBe('0');
  expect(report.blockers).toEqual(expect.arrayContaining(['TIME_BASIS', 'CAPACITY', 'DATABASE_IDENTITY', 'SHARED_CLUSTER']));
  const controls = [
    { id: 'p09-time-0', utc: '2025-11-02T05:59:59.999999Z', local: '2025-11-02T01:59:59.999999' },
    { id: 'p09-time-1', utc: '2025-11-02T06:00:00.000000Z', local: '2025-11-02T01:00:00.000000' },
  ];
  await sql.begin('read only', async tx => {
    expect([...(await measureZone(tx, 'America/New_York', controls))]).toEqual(controls);
    expect(await tx`SELECT id FROM public.program_terms`).toHaveLength(0);
  });
  expect((await inspect(sql, cluster.connect('fork'), proof)).blockers).toContain('SAME_DATABASE');
  await cluster.createMigratedDatabase('occupied');
  const occupied = cluster.connect('occupied');
  await occupied`INSERT INTO public."user"(id,name,email,email_verified) VALUES ('u','synthetic','u@example.invalid',false)`;
  expect((await inspect(sql, occupied, proof)).blockers).toContain('TARGET_NOT_EMPTY');
  const u = extract('U').steps[0]!;
  await sql`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${u.hash},${u.when})`;
  const mixed = await inspect(sql, target, proof);
  expect(mixed.blockers).toContain('SOURCE_LINEAGE');
  expect(mixed.stage).toBe('UNKNOWN');
  expect(await target`SELECT id FROM public."user"`).toHaveLength(0);
  const { sql: changed } = await legacyFixture(cluster, 'drift', 8);
  await changed`ALTER TABLE public.reward ADD COLUMN synthetic text`;
  expect((await inspect(changed, target, proof)).stage).toBe('UNKNOWN');
});

it('blocks settlement view drift even when its columns and the migration journal are unchanged', async () => {
  const { sql } = await legacyFixture(cluster, 'view_source', 8);
  await cluster.createMigratedDatabase('view_target');
  const target = cluster.connect('view_target');
  expect((await inspect(sql, target, proof)).blockers).not.toContain('TARGET_LINEAGE');
  const [view] = await target<{ definition: string }[]>`SELECT pg_get_viewdef('partner.commission_net'::regclass) AS definition`;
  await target.unsafe(`CREATE OR REPLACE VIEW partner.commission_net AS ${view!.definition.replace(/;\s*$/, '')} LIMIT 0`);
  expect((await inspect(sql, target, proof)).blockers).toContain('TARGET_LINEAGE');
});

it('baseIsNotAnEmptyFork: preserve the old key, disputed orders, owners, money and definition ID', async () => {
  const target = cluster.connect('clean');
  const { sql } = await legacyFixture(cluster, 'base', 3);
  await sql`INSERT INTO public."user"(id,name,email,email_verified) VALUES ('u','synthetic','u@example.invalid',false)`;
  await sql`INSERT INTO apikey(id,key,user_id) VALUES ('old','synthetic-only','u')`;
  await sql`INSERT INTO product(id,name) VALUES ('a','A'),('b','B')`;
  await sql`INSERT INTO participant(id,product_id,external_id) VALUES ('one','a','same'),('two','b','same')`;
  await sql`INSERT INTO program(id,product_id,program_template_id,name,status) VALUES ('p','a','single-sided','P','active')`;
  await sql`INSERT INTO reward(id,participant_id,program_id,reward_type,status,amount,currency)
    VALUES ('r','one','p','cash','disbursed',1.25,'ZZZ')`;
  await sql`INSERT INTO event_definition(id,name,type) VALUES ('foreign','Signup','signup'),('d','Purchase','purchase')`;
  await sql`INSERT INTO event(id,product_id,event_definition_id,metadata) VALUES
    ('e1','a','d','{"orderId":"dupe"}'),('e2','a','d','{"orderId":"dupe"}')`;
  const result = await inspect(sql, target, proof);
  expect(result.stage).toBe('B');
  expect(result.blockers).toEqual(expect.arrayContaining(['SOURCE_LINEAGE','OWNER_MAPPING_REQUIRED','UNKNOWN_CURRENCY','DUPLICATE_ORDER']));
  expect(JSON.stringify(result)).not.toMatch(/synthetic-only|example.invalid|dupe|foreign/);
  expect(await sql`SELECT user_id FROM apikey`).toMatchObject([{ user_id: 'u' }]);
  expect(await sql`SELECT id FROM event_definition WHERE type='signup'`).toMatchObject([{ id: 'foreign' }]);
  const pushed = await legacyFixture(cluster, 'pushed', 3, true);
  const push = await inspect(pushed.sql, target, proof);
  expect(push.stage).toBe('B_PUSH');
  expect(push.blockers).toContain('SOURCE_LINEAGE');
  expect(await pushed.sql`SELECT to_regclass('drizzle.__drizzle_migrations') AS journal`).toMatchObject([{ journal: null }]);
  const prefix = await legacyFixture(cluster, 'prefix', 4);
  expect((await inspect(prefix.sql, target, proof)).stage).toBe('F:4');
});

it('reports an existing F payout without creating another, changing its state or inferring the time basis', async () => {
  const { sql } = await legacyFixture(cluster, 'money', 8);
  await sql`INSERT INTO public."user"(id,name,email,email_verified) VALUES ('u','synthetic','u@example.invalid',true)`;
  await sql`INSERT INTO product(id,name) VALUES ('a','A')`;
  await sql`INSERT INTO participant(id,product_id,owner_user_id,ownership_verified_by,ownership_verified_at)
    VALUES ('one','a','u','u','2025-01-01T00:00:00Z')`;
  await sql`INSERT INTO payout(id,product_id,participant_id,currency,amount_minor,idempotency_key,requested_by,recipient,audit)
    VALUES ('old','a','one','USD',125,'synthetic-only','u','{}','[]')`;
  const unapproved = { ...proof,
    time: { zone: 'UTC', dstEvidence: 'a'.repeat(64), precisionEvidence: 'b'.repeat(64) } };
  const result = await inspect(sql, cluster.connect('clean'), unapproved);
  expect(result.timeBasis).toBeNull();
  expect(result.source.counts['public.payout']).toBe('1');
  expect(result.blockers).toContain('TIME_BASIS');
  expect(await sql`SELECT id,status,amount_minor::text FROM payout`).toMatchObject([{ id: 'old', status: 'requested', amount_minor: '125' }]);
});

it('rejects stray and detached journal sequences even with unchanged hashes and business tables', async () => {
  const { sql } = await legacyFixture(cluster, 'journal_source', 8);
  await cluster.createMigratedDatabase('journal_target');
  const target = cluster.connect('journal_target');
  await target`ALTER SEQUENCE drizzle.partner_migrations_id_seq OWNED BY NONE`;
  const detached = await inspect(sql, target, proof);
  expect(detached.stage).toBe('F');
  expect(detached.blockers).toContain('TARGET_LINEAGE');
  await sql`CREATE SEQUENCE drizzle.partner_migrations_id_seq`;
  expect((await inspect(sql, cluster.connect('clean'), proof)).stage).toBe('UNKNOWN');
});
