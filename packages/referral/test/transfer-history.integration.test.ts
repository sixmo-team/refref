import { createHash } from 'node:crypto';
import { partnerSchema as p, schema } from '@refref/coredb';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { createTenantWorld, createWorkspaceProject, migratedDatabase } from '../../coredb/test/tenant-world.js';
import { finalizeHistory, historyRows, importHistory, parseHistoryMapping, type HistoryBatch } from '../src/transfer/history.js';
import type { SourceRecord } from '../src/transfer/preflight.js';
import { Database } from '@refref/coredb/effect';
import { Effect } from 'effect';
import { partnerTermsFingerprint, currentTermsId } from '../src/partner/membership.js';
import { portalOperation } from '../src/partner/portal.js';

let cluster: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => { cluster = await startPostgres(); });
afterAll(async () => { await cluster?.close(); });

async function fixture(key: string) {
  const client = await migratedDatabase(cluster, key);
  const world = await createTenantWorld(client);
  const { projectId } = await createWorkspaceProject(client, key);
  const db = drizzle(client, { schema });
  const userId = world.users.ownerA.userId;
  await db.insert(p.projectPolicy).values({ projectId, ingress: 'partner', customerKind: 'individual' });
  for (const id of ['buyer', 'owner']) {
    await db.insert(schema.participant).values({ id, projectId, kind: 'individual', externalId: `external-${id}`,
      provenance: { principal: 'system:transfer', operation: 'import' } });
    await db.insert(p.identity).values({ projectId, participantId: id, externalId: `external-${id}`, origin: 'classic', kind: 'individual' });
  }
  await db.insert(p.owner).values({ projectId, userId, participantId: 'owner', verifiedBy: userId });
  const at = '2025-01-02T03:04:05.001234Z', later = '2025-01-03T03:04:05.001234Z';
  const scope = { projectId, programId: 'frozen' };
  function record(table: string, id: string, fields: SourceRecord['values']): SourceRecord {
    return { table: `public.${table}`, id, absent: [], columns: {}, values: { id, created_at: at, updated_at: later, ...fields } };
  }
  const programs = ['frozen', 'classic'].map(id => ({ id, version: 2, revision: 3, projectId, mode: id,
    templateId: id === 'frozen' ? 'single-sided' : 'double-sided' }));
  const terms = ['old', 'new'].map((id, i) => ({ id, ...scope, version: i + 1, mode: 'frozen', fingerprint: String(i).repeat(64) }));
  const commission = { basis: null, rules: [] };
  const snapshot = { schemaVersion: 1, calculationVersion: 1, acceptedAt: at, offerVersion: 'a'.repeat(64), firstPaidOnly: true,
    attribution: { productId: projectId, programId: 'frozen', codeId: 'one', codeValue: 'one', referrerParticipantId: 'owner' },
    buyerDiscount: { kind: 'none' }, commission, pricing: { currency: 'USD', planCode: 'base', priceVersion: 'v1', baseAmountMinor: 123,
      discountAmountMinor: 0, payableAmountMinor: 123, buyerDiscountApplicable: false, buyerDiscountReason: null } };
  const economics = { calculationVersion: 1, currency: 'USD', firstPaidOnly: true, buyerDiscount: snapshot.buyerDiscount, commission, validityDays: null };
  const review = { version: 1, approvedAt: at, approvedBy: userId, startDate: at, endDate: null, digest: 'c'.repeat(64),
    rewardConfig: { firstPaidOnly: true }, economics, effectiveRules: [], confirmation: { source: 'fixture' } };
  const outstanding = { ...scope, version: 1, orderId: 'unpaid', externalId: 'outside', snapshot, closedAt: later, evidence: 'synthetic-order' };
  const shared = { product_id: projectId, program_id: 'frozen' };
  const codes = ['one', 'two', 'three'];
  const records = [
    ...programs.map(({ id }) => record('program', id, { product_id: projectId, name: id, status: 'archived', config: null,
      program_template_id: id === 'frozen' ? 'single-sided' : 'double-sided', start_date: null, end_date: null })),
    ...terms.map(({ id, fingerprint }) => record('program_terms', id, { ...shared, created_at: id === 'old' ? at : later,
      body: `  ${id} agreement `.repeat(24), terms_fingerprint: fingerprint, reward_config: JSON.stringify({ firstPaidOnly: true }),
      commission: JSON.stringify(commission), start_date: at, end_date: null, published_by: userId })),
    record('program_acceptance', 'accepted', { ...shared, participant_id: 'owner', user_id: userId, terms_id: 'old' }),
    ...codes.map(code => record('refcode', code, { ...shared, participant_id: 'owner', code, is_active: 'false' })),
    ...[...codes, null].map(code => record('referral', `ref-${code}`, { ...shared, program_id: code ? 'frozen' : null,
      referrer_id: 'owner', external_id: 'external-buyer', refcode_id: code, applied_code: code, name: null, email: null })),
    record('event_definition', 'sale', { name: 'Historic', type: 'purchase', description: null, config: null }),
    record('event', 'claimed', { ...shared, referral_id: 'ref-one', participant_id: 'buyer', business_key: 'A', event_definition_id: 'sale',
      status: 'processed', occurred_at: later, metadata: JSON.stringify({ schemaVersion: 2, source: 'api', orderId: 'A', orderAmountMinor: 123,
        currency: 'USD', referralSnapshot: snapshot }) }),
    record('event', 'repeat', { ...shared, program_id: null, referral_id: 'ref-null', participant_id: 'buyer', business_key: null,
      event_definition_id: 'sale', status: 'processed', occurred_at: at, metadata: '{"schemaVersion":1,"orderId":"B","source":"api","orderAmount":10}' }),
  ];
  const summary = { schema: 'f'.repeat(64), checkpoint: '1:1:', bytes: '0', version: 160000,
    counts: { 'public.program': '2', 'public.program_terms': '2', 'public.reward_rule': '0', 'public.reflink': '0' } };
  const bytes = Buffer.from(JSON.stringify({ sourceCatalog: summary.schema, checkpoint: summary.checkpoint, timeBasis: 'UTC', archiveRef: 'synthetic',
    cutoverAt: later, programs: programs.map(g => ({ ...g, reviews: g.mode === 'frozen' ? [review] : [] })),
    terms, rules: [], links: [], custom: [], orders: [outstanding], acknowledgements: [],
    claims: [{ projectId, buyerId: 'buyer', eventId: 'claimed' }] }));
  const receipts: string[] = [];
  const batch: HistoryBatch = {
    inventory: { source: summary, target: { ...summary, counts: {} }, stage: 'F', timeBasis: 'UTC', blockers: [] },
    rows: historyRows(records, (source, key) => source.values[key]!),
    mapping: parseHistoryMapping(bytes, createHash('sha256').update(bytes).digest('hex')),
    async firstClaim(project, buyer) { return project === projectId && buyer === 'buyer' ? 'claimed' : null; },
    async record(_tx, entry) { receipts.push(entry.sourceId); },
  };
  const run = () => db.transaction(async tx => {
    await importHistory(tx, batch);
    await finalizeHistory(tx, batch.mapping);
  });
  return { db, run, batch, receipts, records, projectId, outstanding, userId, record };
}

it('currentEdition: import an enrolled F seller without reissuing the edition or losing a previous signed document', async () => {
  const { db, batch, record, projectId, userId } = await fixture('activeedition');
  const at = '2025-01-03T03:04:05.001234Z';
  const scope = { projectId, programId: 'live' };
  const rewardConfig = { referrer: { basis: 'payable_amount', currency: 'USD', type: 'cash', value: 5, valueType: 'percentage' } };
  const config = { rewardConfig, selfService: { enabled: true, termsId: 'revision2' },
    serverTracking: { calculationVersion: 1, approvedAt: at, approvedBy: userId, ownershipVerified: true,
      termsFingerprint: createHash('sha256').update(JSON.stringify(rewardConfig)).digest('hex') } };
  const rule = { id: 'commission', type: 'referrer_purchase_reward', priority: 1, origin: 'template' as const,
    config: { schemaVersion: 1, trigger: { event: 'purchase' }, participantType: 'referrer',
      reward: { type: 'cash', unit: 'percent', currency: 'USD', amount: 5 } } };
  const commission = { basis: 'payable_amount', rules: [{ ruleId: rule.id, priority: 1, config: rule.config }] };
  const economics = { calculationVersion: 1, currency: 'USD', firstPaidOnly: false, commission,
    buyerDiscount: { kind: 'none' }, validityDays: null };
  const program = { id: 'live', projectId, templateId: 'single-sided', mode: 'frozen' as const, revision: 1, version: 2 };
  const digest = partnerTermsFingerprint({ ...program, startDate: null, endDate: null, createdAt: new Date(at), updatedAt: new Date(at),
    name: 'Live', status: 'active', selfService: true, serverTracking: true, approvedEconomics: economics, config,
    approvedBy: userId, approvedAt: new Date(at) }, [rule]);
  const review = { approvedAt: at, approvedBy: userId, startDate: null, endDate: null, version: 2, digest,
    rewardConfig, economics, effectiveRules: [rule], confirmation: { source: 'operator' } };
  const terms = [1, 2].map(version => ({ ...scope, version, id: `revision${version}`, mode: 'frozen', fingerprint: String(version).repeat(64) }));
  const fields = { product_id: projectId, program_id: 'live' };
  const records = [record('program', 'live', { product_id: projectId, name: 'Live', status: 'active', config: JSON.stringify(config),
    program_template_id: program.templateId, start_date: null, end_date: null }),
    record('reward_rule', rule.id, { program_id: 'live', type: rule.type, name: 'Cash', description: null, priority: '1',
      config: JSON.stringify(rule.config), is_active: 'true' }),
    ...terms.map(t => record('program_terms', t.id, { ...fields, created_at: t.version === 2 ? at : '2025-01-02T03:04:05.001234Z',
      body: `Approved ${t.id}. `.repeat(20), terms_fingerprint: t.fingerprint, published_by: userId, start_date: null,
      end_date: null, reward_config: JSON.stringify(rewardConfig), commission: JSON.stringify(commission) })),
    ...terms.map(t => record('program_acceptance', `accepted-${t.version}`, { ...fields, participant_id: 'owner', user_id: userId,
      terms_id: t.id, created_at: at }))];
  const source = batch.inventory.source;
  source.counts['public.program'] = source.counts['public.reward_rule'] = '1';
  const bytes = Buffer.from(JSON.stringify({ sourceCatalog: source.schema, checkpoint: source.checkpoint, timeBasis: 'UTC',
    archiveRef: 'synthetic', cutoverAt: at, programs: [{ ...program, reviews: [review] }], rules: [{ ...scope, id: rule.id,
      type: rule.type, priority: 1, origin: rule.origin, isActive: true, effectiveConfig: rule.config }], terms,
    links: [], custom: [], orders: [], acknowledgements: [], claims: [] }));
  const mapping = parseHistoryMapping(bytes, createHash('sha256').update(bytes).digest('hex'));
  await db.transaction(async tx => {
    await importHistory(tx, { ...batch, mapping, rows: historyRows(records, (source, key) => source.values[key]!) });
    await finalizeHistory(tx, mapping);
    const [live] = await tx.select().from(p.program).where(eq(p.program.id, 'live'));
    expect(await currentTermsId(tx, live!)).toBe('revision2');
  });
  for (const t of terms) {
    const document = await Effect.runPromise(portalOperation(t.version === 2 ? null : userId, 'rules', { termsId: t.id })
      .pipe(Effect.provideService(Database, db)));
    expect(document).toMatchObject({ termsId: t.id, body: `Approved ${t.id}. `.repeat(20), version: t.version,
      effectiveRules: [{ id: rule.id, config: { reward: { amount: 5 } } }] });
  }
  expect(await db.select({ id: p.acceptance.id, termsId: p.acceptance.termsId }).from(p.acceptance).orderBy(p.acceptance.id))
    .toEqual([{ id: 'accepted-1', termsId: 'revision1' }, { id: 'accepted-2', termsId: 'revision2' }]);
});
it('oldTermsAndClaims: preserve the old acceptance, inactive codes, incomplete referral and flagged buyer-only claim', async () => {
  const { db, run, records, receipts, projectId, outstanding } = await fixture('history');
  await run();
  expect(receipts).toEqual(records.map(r => r.id));
  expect(await db.select().from(p.program).where(eq(p.program.id, 'frozen'))).toMatchObject([{ revision: 3, status: 'archived' }]);
  expect(await db.select({ id: p.terms.id, body: p.terms.body, fingerprint: sql<string>`${p.terms.sourceEdition}->>'fingerprint'` })
    .from(p.terms).orderBy(p.terms.version))
    .toEqual(records.filter(r => r.table === 'public.program_terms').map(({ id, values }) => ({ id, body: values.body, fingerprint: values.terms_fingerprint })));
  expect(await db.select().from(p.acceptance)).toMatchObject([{ termsId: 'old', participantId: 'owner' }]);
  expect((await db.select().from(p.referral)).map(r => r.id).sort()).toEqual(['ref-null', 'ref-one', 'ref-three', 'ref-two']);
  expect(await db.$count(p.codeKey, eq(p.codeKey.engine, 'partner'))).toBe(3);
  expect(await db.select().from(p.firstClaim)).toEqual([{ projectId, buyerId: 'buyer', eventId: 'claimed', firstPaidOnly: true }]);
  expect(await db.$count(p.resourceOwner, eq(p.resourceOwner.projectId, projectId))).toBe(2);
  expect(await db.select().from(p.orderEvidence)).toEqual([{ ...outstanding, closedAt: new Date(outstanding.closedAt) }]);
  expect(await db.$count(p.purchase, eq(p.purchase.externalResourceId, 'unpaid'))).toBe(0);
  expect(await db.select().from(p.purchase).where(eq(p.purchase.id, 'repeat'))).toMatchObject([{ currency: null, paidMinor: null, externalResourceId: 'B' }]);
  expect(await db.select({ origin: p.event.transport, outcome: p.event.outcome, micros: sql<string>`to_char(${p.event.occurredAt}, 'US')` })
    .from(p.event).where(eq(p.event.id, 'claimed'))).toEqual([{ origin: 'unknown', outcome: 'unknown', micros: '001234' }]);
  expect(await db.$count(schema.event, eq(schema.event.projectId, projectId))).toBe(0);
  expect(await db.$count(p.commission)).toBe(0);
});

it('historyIsEvidenceNotReplay: mismatched participant claim rolls back all pages and order ownership', async () => {
  const { db, batch, run } = await fixture('contradiction');
  batch.firstClaim = async () => 'repeat';
  await expect(run()).rejects.toThrow('Unresolved transfer history');
  expect(await db.$count(p.program)).toBe(0);
  expect(await db.$count(p.resourceOwner)).toBe(0);
});
