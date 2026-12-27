import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { schema, type DBType } from '@refref/coredb';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { migratedDatabase } from '../../coredb/test/tenant-world.js';
import { finalizeIdentityPolicies, identityRows, identityTables, importIdentities, parseVerifiedMapping, type IdentityBatch } from '../src/transfer/identities.js';
import { finalizeHistory, historyRows, historyTables, importHistory, parseHistoryMapping } from '../src/transfer/history.js';
import { auditMoney, financeRows, financeTables, importFinance, parseFinanceMapping } from '../src/transfer/finance.js';
import { catalogDigest, extract, inspect, pages, type Inventory, type SourcePages } from '../src/transfer/preflight.js';
import { sourceClock } from '../src/transfer/source-time.js';
import { assertJournal, auditProjection, compareRehearsals, computeSourceDigest, readCheckpoint, targetDigest } from '../src/transfer/verify.js';
import { legacyFixture } from './transfer-source.js';

let cluster: Awaited<ReturnType<typeof startPostgres>>;
type Client = DBType['$client'];
const checksum = (input: Buffer | string) => createHash('sha256').update(input).digest('hex');
const readOnly = 'isolation level repeatable read read only';
beforeAll(async () => { cluster = await startPostgres(); });
afterAll(async () => { await cluster?.close(); });

async function destination(name: string) {
  const client = await migratedDatabase(cluster, name);
  // Use the real journal schema in an owned disposable clone. Never create
  // the operational roles, installation marker or admission files in tests.
  const ddl = readFileSync(new URL('../scripts/transfer/receipts.sql', import.meta.url), 'utf8');
  await client`CREATE SCHEMA refref_guard`;
  await client.unsafe(ddl.slice(ddl.indexOf('CREATE TABLE'), ddl.indexOf('GRANT SELECT')));
  return client;
}

it('interruptAfterEveryPhase: atomic rollback, independent replay, logical restore and hidden row drift', async () => {
  const { sql: source, catalogs } = await legacyFixture(cluster, 'rehearsal_source', 8);
  await source`INSERT INTO public."user"(id,name,email,email_verified,created_at)
    VALUES ('merchant','Example','synthetic@example.invalid',true,'2025-01-01 01:23:45.123456')`;
  await source`INSERT INTO public.org(id,name,slug) VALUES ('w','Example','company')`;
  await source`INSERT INTO public.org_user(id,org_id,user_id,role) VALUES ('membership','w','merchant','owner')`;
  await source`INSERT INTO public.product(id,name,org_id,slug,url) VALUES ('shop','Example','w','Old_Shop','https://example.invalid/')`;
  await source`INSERT INTO public.product_secret(id,product_id,client_id,client_secret) VALUES ('old','shop','former','discard')`;
  const programId = 'prg_abcdefghijklmnopqrstuvwx', templateId = 'pgt_abcdefghijklmnopqrstuvwx';
  const definitionId = 'evd_abcdefghijklmnopqrstuvwx', referralId = 'ref_abcdefghijklmnopqrstuvwx';
  const codeId = 'rc_abcdefghijklmnopqrstuvwx', linkId = 'rl_abcdefghijklmnopqrstuvwx';
  const assignment = { id: 'pru_abcdefghijklmnopqrstuvwx', programId, userId: 'merchant', productId: 'shop', role: 'member', workspaceRole: 'owner' };
  await source`INSERT INTO public.event_definition(id,name,type) VALUES ('historic','Historic signup','signup'),(${definitionId},'Demo','demo')`;
  await source`INSERT INTO public.participant(id,product_id,external_id,owner_user_id,ownership_verified_by,ownership_verified_at)
    VALUES ('seller','shop','merchant','merchant','merchant','2025-01-02T00:00:00Z')`;
  await source`INSERT INTO public.participant(id,product_id,external_id) VALUES ('buyer','shop','customer')`;
  await source`INSERT INTO public.program(id,product_id,name,program_template_id,status)
    VALUES (${programId},'shop','Original',${templateId},'archived')`;
  await source`INSERT INTO public.program_user(id,program_id,user_id,role) VALUES (${assignment.id},${programId},'merchant','member')`;
  await source`INSERT INTO public.refcode(id,product_id,program_id,participant_id,code,is_active)
    VALUES (${codeId},'shop',${programId},'seller','seller',false)`;
  await source`INSERT INTO public.referral(id,product_id,program_id,referrer_id,external_id,refcode_id,applied_code)
    VALUES (${referralId},'shop',${programId},'seller','customer',${codeId},'seller')`;
  await source`INSERT INTO public.reflink(id,product_id,refcode_id,slug) VALUES (${linkId},'shop',${codeId},'Seller_One')`;
  await source`INSERT INTO public.reward(id,created_at,updated_at,participant_id,program_id,reward_type,status,currency,amount)
    VALUES ('credit','2025-01-03','2025-01-03','seller',${programId},'cash','approved','USD',2.11)`;
  await source`INSERT INTO public.payout(id,created_at,updated_at,participant_id,product_id,amount_minor,currency,idempotency_key,
    requested_by,recipient,audit) VALUES ('held','2025-01-04','2025-01-04','seller','shop',100,'USD','request','merchant',
    '{"name":"Seller","details":"account","providedAt":"2025-01-04T00:00:00Z","providedBy":"merchant"}',
    '[{"actorId":"merchant","status":"requested","at":"2025-01-04T00:00:00Z"}]')`;
  const one = await destination('rehearsal_first'), two = await destination('rehearsal_second');
  const restored = await destination('rehearsal_restore');
  const evidence = { catalogs: { ...catalogs, target: await catalogDigest(one) }, sourceMarker: 'source', targetMarker: 'target' };
  const inspected = await inspect(source, one, evidence);
  expect(inspected.stage).toBe('F');
  expect(inspected.blockers).toEqual(expect.arrayContaining(['TIME_BASIS', 'SHARED_CLUSTER']));
  // Domain input for a synthetic UTC fixture. It is not sent to rehearse() or
  // verify(); the actual admission above must still refuse this test cluster.
  const inventory: Inventory = { stage: 'F', timeBasis: 'UTC', blockers: [], source: inspected.source, target: inspected.target };
  const origin = { sourceCatalog: inventory.source.schema, checkpoint: inventory.source.checkpoint, timeBasis: 'UTC',
    archiveRef: 'synthetic-only', cutoverAt: '2026-01-01T00:00:00Z' };
  const members = [{ id: 'membership', orgId: 'w', userId: 'merchant', role: 'owner' }];
  const projects = [{ id: 'shop', orgId: 'w', liveSlug: 'shop-live', sandboxId: 'test-shop', sandboxSlug: 'shop-test',
    customerKind: 'individual', ingress: 'partner', mixedEvidence: null, console: false, domains: [] }];
  const identityBytes = Buffer.from(JSON.stringify({ ...origin, users: [{ id: 'merchant', admission: 'merchant' }],
    members, projects, participants: [{ id: 'seller', productId: 'shop', externalId: 'merchant', ownerUserId: 'merchant', origin: 'classic' },
      { id: 'buyer', productId: 'shop', externalId: 'customer', ownerUserId: null, origin: 'classic' }],
    keys: [], productUsers: [], programUsers: [assignment] }));
  const link = { id: linkId, projectId: 'shop', codeId, productSlug: 'Old_Shop', destination: 'https://example.invalid/start' };
  const historyBytes = Buffer.from(JSON.stringify({ ...origin, programs: [{ id: programId, projectId: 'shop',
    version: 1, revision: 1, mode: 'classic', templateId, reviews: [] }], rules: [], terms: [], links: [link],
    custom: [], acknowledgements: [], claims: [], orders: [] }));
  const account = { projectId: 'shop', participantId: 'seller', currency: 'USD' };
  const financeBytes = Buffer.from(JSON.stringify({ ...origin, acknowledgements: [],
    manual: [{ ...account, id: 'credit', amountMinor: '211', programId, evidence: 'voucher' }],
    payouts: [{ ...account, id: 'held', amountMinor: '100', status: 'requested', assignedTo: null,
      executionNamespace: null, externalReference: null, outcome: 'unexecuted', evidence: 'register' }] }));
  const finance = parseFinanceMapping(financeBytes, checksum(financeBytes));
  const identities = parseVerifiedMapping(identityBytes, checksum(identityBytes));
  const history = parseHistoryMapping(historyBytes, checksum(historyBytes));
  const utc = sourceClock(origin.timeBasis);
  const tables = extract('F').steps.at(-1)!.tables;
  await source.begin(readOnly, async src => {
    await src`SET LOCAL TIME ZONE 'UTC'`;
    await src`SET LOCAL DateStyle = 'ISO, YMD'`;
    const read: SourcePages = name => pages(src, name, tables, tables);
    const sourceDigest = await computeSourceDigest(read, inventory.source.counts);
    const snapshot = checksum(`${sourceDigest}:${checksum(identityBytes)}:${checksum(historyBytes)}:${checksum(financeBytes)}`);
    const record: IdentityBatch['record'] = async (tx, entry) => {
      await tx.execute(sql`INSERT INTO refref_guard.transfer_receipt(snapshot,source_table,source_id,disposition,detail)
        VALUES (${snapshot},${entry.sourceTable},${entry.sourceId},${entry.disposition},${JSON.stringify(entry.detail)}::jsonb)`);
    };
    function load(client: Client, interrupt?: string, isolationLevel: 'read committed' | 'serializable' = 'read committed', mapping = history, policy = identities) {
      return drizzle(client, { schema }).transaction(async tx => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
        await assertJournal(tx);
        for (const table of identityTables) for await (const page of read(table)) {
          await importIdentities(tx, { inventory, rows: identityRows(page, utc), record }, policy);
        }
        if (interrupt === 'identity') throw new Error('interrupted');
        for (const table of historyTables) for await (const page of read(table)) {
          await importHistory(tx, { inventory, rows: historyRows(page, utc), record, mapping,
            async firstClaim() { throw new Error('Unexpected event in identity fixture'); } });
        }
        if (interrupt === 'history') throw new Error('interrupted');
        for (const table of financeTables) for await (const page of read(table)) {
          await importFinance(tx, { inventory, rows: financeRows(page, utc), record, mapping: finance });
        }
        if (interrupt === 'finance') throw new Error('interrupted');
        await finalizeIdentityPolicies(tx, inventory, policy, mapping);
        await finalizeHistory(tx, mapping);
        await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
        const sealed = await targetDigest(tx);
        await tx.execute(sql`INSERT INTO refref_guard.transfer_completion(snapshot,manifest,target_digest)
          VALUES (${snapshot},${checksum('synthetic-only')},${sealed})`);
        if (interrupt === 'sealed') throw new Error('interrupted');
        return sealed;
      }, { isolationLevel });
    }
    // This local domain fixture is NOT the admitted refref_target writer.
    // Neither its owner status nor a disposable DB permits a stale policy.
    await expect(load(one, undefined, 'serializable')).rejects.toMatchObject({ cause: { code: '23514', message: 'Policy activation requires a current inventory' } });
    expect(await one`SELECT id FROM public.project`).toEqual([]);
    const crossed = Buffer.from(JSON.stringify({ ...JSON.parse(identityBytes.toString()),
      projects: [{ ...projects[0], ingress: 'mixed', mixedEvidence: 'inventory', domains: [
        { id: 'a', engine: 'native', participantIds: ['buyer'], evidence: 'native registration' },
        { id: 'b', engine: 'partner', participantIds: ['seller'], evidence: 'partner registration' },
      ] }] }));
    await expect(load(one, undefined, 'read committed', history, parseVerifiedMapping(crossed, checksum(crossed))))
      .rejects.toMatchObject({ cause: { code: '23514', message: 'Incomplete or overlapping purchase domains' } });
    expect(await one`SELECT id FROM partner.referral`).toEqual([]);
    async function audit(client: Client) {
      const target = (await inspect(source, client, evidence)).target;
      return client.begin(readOnly, async tx => {
        await assertJournal(tx);
        const checkpoint = await readCheckpoint(tx);
        const result = await auditProjection(tx, read, { identities, history, finance, snapshot, source: inventory.source.counts, target: target.counts });
        await auditMoney(src, tx, finance);
        const [db] = await tx`SELECT current_database() AS name`;
        const unexplained = result.differences.reduce((sum, item) => sum + item.count, 0);
        return { ...checkpoint, ...result, snapshot, instanceDigest: checksum(db!.name), blocking: unexplained + result.newPayments, unexplained };
      });
    }
    for (const change of [{ productSlug: 'old_shop' }, { destination: 'https://foreign.invalid/' }]) {
      const wrong = { ...history, links: new Map([[link.id, { ...link, ...change }]]) };
      await expect(load(one, undefined, 'read committed', wrong)).rejects.toThrow('Unresolved transfer history');
      expect(await one`SELECT id FROM partner.link`).toEqual([]);
    }
    for (const phase of ['identity', 'history', 'finance', 'sealed']) {
      await expect(load(one, phase)).rejects.toThrow('interrupted');
      expect(await one`SELECT id FROM public.project`).toEqual([]);
      expect(await one`SELECT id FROM partner.payout`).toEqual([]);
      expect(await one`SELECT id FROM partner.commission`).toEqual([]);
      expect(await one`SELECT snapshot FROM refref_guard.transfer_receipt`).toEqual([]);
      expect(await one`SELECT snapshot FROM refref_guard.transfer_completion`).toEqual([]);
    }
    const sealed = await load(one);
    const first = await audit(one);
    expect(first).toMatchObject({ blocking: 0, unexplained: 0, newPayments: 0, targetDigest: sealed, sourceDigest, differences: [] });
    expect(first.counts['public.product_secret']).toMatchObject({ revoked: 1, imported: 0 });
    expect(Object.keys(first.counts)).toHaveLength(24);
    expect(JSON.stringify(first)).not.toMatch(/discard|synthetic@example|merchant|Old_Shop/);
    expect(await audit(one)).toEqual(first);
    await load(two);
    const second = await audit(two);
    expect(second.businessDigest).toEqual(first.businessDigest);
    expect(second.credentialDigest).not.toEqual(first.credentialDigest);

    // Bounded logical copy of the non-empty fixture relations, using the
    // already migrated third database with every FK/trigger still active.
    const populated = ['public.user', 'partner.account_state', 'partner.console_admission', 'public.workspace',
      'public.workspace_member', 'public.project', 'public.project_secret', 'public.attribution_policy_version',
      'partner.project_policy', 'public.participant', 'partner.owner', 'partner.identity', 'partner.program', 'partner.event_definition',
      'partner.code', 'partner.link', 'partner.referral', 'partner.commission', 'partner.payout', 'partner.payout_action',
      'refref_guard.transfer_receipt', 'refref_guard.transfer_completion'];
    await one.begin(readOnly, async backup => restored.begin(async restore => {
      for (const name of populated) {
        const relation = name.split('.').map(part => `"${part}"`).join('.');
        // The sandbox BEFORE trigger needs its Live counterpart first.
        const order = name === 'public.project' ? ' ORDER BY t.environment' : '';
        const [row] = await backup.unsafe(`SELECT jsonb_agg(to_jsonb(t)${order})::text AS rows FROM ${relation} t`);
        // The code trigger re-creates code_key; PostgreSQL regenerates normalized_slug.
        const fields = name === 'partner.link' ? 'id,created_at,updated_at,project_id,product_slug,slug,code_id,destination' : '*';
        const into = fields === '*' ? relation : `${relation} (${fields})`;
        await restore.unsafe(`INSERT INTO ${into} SELECT ${fields} FROM jsonb_populate_recordset(NULL::${relation},$1::text::jsonb)`, [row!.rows]);
      }
    }));
    const recovered = await audit(restored);
    expect(await restored`SELECT id,template_id,mode FROM partner.program`).toEqual([{ id: programId, template_id: templateId, mode: 'classic' }]);
    expect(await restored`SELECT disposition,detail FROM refref_guard.transfer_receipt
      WHERE source_table='public.program_user' AND source_id=${assignment.id}`)
      .toMatchObject([{ disposition: 'archived', detail: { ...assignment, workspaceId: 'w' } }]);
    expect(await restored`SELECT id FROM partner.acceptance`).toEqual([]);
    expect(await restored`SELECT type FROM partner.event_definition WHERE id=${definitionId}`).toEqual([{ type: 'demo' }]);
    expect(await restored`SELECT id,participant_id,program_id,is_active FROM partner.code`)
      .toEqual([{ id: codeId, participant_id: 'seller', program_id: programId, is_active: false }]);
    expect(await restored`SELECT id,program_id,external_id,referrer_id,code_id,applied_code FROM partner.referral`)
      .toEqual([{ id: referralId, program_id: programId, external_id: 'customer', referrer_id: 'seller', code_id: codeId, applied_code: 'seller' }]);
    expect(await restored`SELECT id,project_id,code_id,product_slug,slug,normalized_slug,destination FROM partner.link`).toEqual([
      { id: linkId, project_id: 'shop', code_id: codeId, product_slug: 'Old_Shop', slug: 'Seller_One', normalized_slug: 'seller_one',
        destination: 'https://example.invalid/start' },
    ]);
    expect(await restored`SELECT reserved_minor::text AS held, available_minor::text AS available
      FROM partner.wallet_state('shop','seller','USD')`).toEqual([{ held: '100', available: '111' }]);
    expect(compareRehearsals(first, second, recovered)).toEqual(first.businessDigest);
    await restored`UPDATE public."user" SET created_at=created_at + interval '1 microsecond' WHERE id='merchant'`;
    const tampered = await audit(restored);
    expect(tampered.targetDigest).not.toBe(first.targetDigest);
    expect(tampered.differences).toContainEqual({ code: 'FIELDS', table: 'public.user', count: 1 });
    expect(() => compareRehearsals(first, second, tampered)).toThrow();
    await two`UPDATE public.project_secret SET client_secret=(SELECT client_secret FROM public.project_secret WHERE project_id='shop')
      WHERE project_id='test-shop'`;
    const shared = await audit(two);
    expect(shared.businessDigest).toEqual(second.businessDigest);
    expect(shared.targetDigest).not.toEqual(second.targetDigest);
    expect(shared.differences).toContainEqual({ code: 'SHARED_SECRET', table: 'public.project_secret', count: 1 });
    expect(() => compareRehearsals(first, shared, recovered)).toThrow();
    await two`UPDATE refref_guard.transfer_receipt SET disposition='quarantined' WHERE source_table='public.user'`;
    await expect(audit(two)).rejects.toThrow('Unverified transfer rehearsal');
    await one`ALTER TABLE refref_guard.transfer_completion ADD COLUMN untrusted text`;
    await expect(one.begin(readOnly, tx => assertJournal(tx))).rejects.toThrow('Unverified transfer rehearsal');
  });
});
