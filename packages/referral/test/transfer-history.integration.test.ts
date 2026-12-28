import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { partnerSchema as p, schema } from '@refref/coredb';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { beforeAll, expect, it } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { createTenantWorld, createWorkspaceProject, migratedDatabase } from '../../coredb/test/tenant-world.js';
import { finalizeHistory, historyRows, historyTables, importHistory, parseHistoryMapping, type HistoryBatch } from '../src/transfer/history.js';
import { catalogDigest, extract, inspect, pages, type Inventory, type SourcePages, type SourceRecord } from '../src/transfer/preflight.js';
import { identityRows, identityTables, importIdentities, parseVerifiedMapping } from '../src/transfer/identities.js';
import { importPage, participantClaims } from '../src/transfer/rehearsal.js';
import { auditMoney, financeRows, financeTables, importFinance, parseFinanceMapping } from '../src/transfer/finance.js';
import { sourceClock } from '../src/transfer/source-time.js';
import { auditProjection } from '../src/transfer/verify.js';
import { commissionResult, decideCommission, disburseLegacy, wallet } from '../src/partner/settlement.js';
import { legacyFixture } from './transfer-source.js';
import { Database } from '@refref/coredb/effect';
import { Effect } from 'effect';
import { partnerTermsFingerprint, currentTermsId } from '../src/partner/membership.js';
import { portalOperation } from '../src/partner/portal.js';
import { acceptClassic } from '../src/partner/events.js';
import { recordMinorPurchase } from '../src/partner/checkout.js';
import { savePartnerProgram } from '../src/partner/program-writers.js';

const repeatId = 'evt_abcdefghijklmnopqrstuvwx';
let cluster: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  cluster = await startPostgres();
  return () => cluster.close();
});

async function fixture(key: string) {
  const client = await migratedDatabase(cluster, key);
  const world = await createTenantWorld(client);
  const { projectId, workspaceId } = await createWorkspaceProject(client, key);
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
  const rewardConfig = { firstPaidOnly: true, referee: { type: 'discount', currency: 'USD', valueType: 'percentage',
    value: 20, minPurchaseAmount: 5, validityDays: 30 } };
  const snapshot = { schemaVersion: 1, calculationVersion: 1, acceptedAt: at, offerVersion: 'a'.repeat(64), firstPaidOnly: true,
    attribution: { productId: projectId, programId: 'frozen', codeId: 'one', codeValue: 'one', referrerParticipantId: 'owner' },
    buyerDiscount: { kind: 'percent', percentDecimal: '20', minPurchaseAmountMinor: 500 }, commission, pricing: { currency: 'USD', planCode: 'base', priceVersion: 'v1', baseAmountMinor: 123,
      discountAmountMinor: 0, payableAmountMinor: 123, buyerDiscountApplicable: false, buyerDiscountReason: null } };
  const economics = { calculationVersion: 1, currency: 'USD', firstPaidOnly: true, buyerDiscount: snapshot.buyerDiscount, commission, validityDays: 30 };
  const review = { version: 1, approvedAt: at, approvedBy: userId, startDate: at, endDate: null, digest: 'c'.repeat(64),
    rewardConfig, economics, effectiveRules: [], confirmation: { source: 'fixture' } };
  const outstanding = { ...scope, version: 1, orderId: 'unpaid', externalId: 'outside', snapshot, closedAt: later, evidence: 'synthetic-order' };
  const shared = { product_id: projectId, program_id: 'frozen' };
  const codes = ['one', 'two', 'three'];
  const referral = (code: string | null) => record('referral', `ref-${code}`, { ...shared,
    program_id: code ? 'frozen' : null, referrer_id: 'owner', external_id: 'external-buyer',
    refcode_id: code, applied_code: code, name: null, email: null });
  const records = [
    ...programs.map(({ id }) => record('program', id, { product_id: projectId, name: id, status: 'archived', config: null,
      program_template_id: id === 'frozen' ? 'single-sided' : 'double-sided', start_date: null, end_date: null })),
    ...terms.map(({ id, fingerprint }) => record('program_terms', id, { ...shared, created_at: id === 'old' ? at : later,
      body: `  ${id} agreement `.repeat(24), terms_fingerprint: fingerprint, reward_config: JSON.stringify(rewardConfig),
      commission: JSON.stringify(commission), start_date: at, end_date: null, published_by: userId })),
    record('program_acceptance', 'accepted', { ...shared, participant_id: 'owner', user_id: userId, terms_id: 'old' }),
    ...codes.map(code => record('refcode', code, { ...shared, participant_id: 'owner', code, is_active: 'false' })),
    ...codes.map(referral),
    record('event_definition', 'sale', { name: 'Historic', type: 'purchase', description: null, config: null }),
    record('event', 'claimed', { ...shared, referral_id: 'ref-one', participant_id: 'buyer', business_key: 'A', event_definition_id: 'sale',
      status: 'processed', occurred_at: later, metadata: JSON.stringify({ schemaVersion: 2, source: 'api', orderId: 'A', orderAmountMinor: 123,
        currency: 'USD', referralSnapshot: snapshot }) }),
    // Mixed batches can introduce another dependency after the first event.
    referral(null),
    record('event', repeatId, { ...shared, program_id: null, referral_id: 'ref-null', participant_id: 'buyer', business_key: null,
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
  return { db, run, batch, receipts, records, projectId, workspaceId, outstanding, userId, record };
}

it('classicOutcome: replay a confirmed F cash-only purchase without repricing, replacing or repairing its ledger', async () => {
  const { db, projectId, workspaceId, userId, batch, record } = await fixture('historiccash');
  await db.insert(schema.workspaceMember).values({ id: 'merchant', workspaceId, userId, role: 'owner' });
  const scope = { projectId, programId: 'classic' };
  const source = batch.inventory.source;
  source.counts['public.program'] = source.counts['public.reward_rule'] = '1';
  source.counts['public.program_terms'] = source.counts['public.payout'] = '0';
  const rule = { ...scope, id: 'historic', priority: 1, type: 'purchase_bonus', origin: 'custom', isActive: false,
    effectiveConfig: { schemaVersion: 1, trigger: { event: 'purchase' }, participantType: 'referee',
      reward: { type: 'cash', currency: 'USD', unit: 'fixed', amount: 90 } } };
  const metadata = { schemaVersion: 1, source: 'api', orderId: 'original', orderAmount: 100,
    customData: { userId: 'external-buyer', currency: 'USD' } };
  const purchase = { buyerId: 'buyer', definitionId: 'sale', referralId: null, codeId: null, metadata };
  const credit = { id: 'issued', ruleId: rule.id, participantId: 'buyer', type: 'cash',
    initial: { amountMinor: '325', currency: 'USD', status: 'approved', disbursedAt: null, metadata: { notes: 'original' } } };
  const approval = { ...scope, id: repeatId, profile: 'partner', transport: 'api', outcome: 'processed',
    evidence: 'retained-worker-result', credits: [credit], purchase };
  const origin = { sourceCatalog: source.schema, checkpoint: source.checkpoint, timeBasis: 'UTC',
    archiveRef: 'synthetic', cutoverAt: '2025-01-04T00:00:00Z' };
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const finance = Buffer.from(JSON.stringify({ ...origin, manual: [], payouts: [], acknowledgements: [] }));
  const time = (row: SourceRecord, key: string) => row.values[key]!;
  const load = (proof: object, config: string | null = null, buyer = 'buyer', facts = metadata) => db.transaction(async tx => {
    const bytes = Buffer.from(JSON.stringify({ ...origin, programs: [batch.mapping.programs.get('classic')],
      rules: [rule], terms: [], links: [], custom: [], orders: [], acknowledgements: [], claims: [], classicProcessing: [proof] }));
    const mapping = parseHistoryMapping(bytes, digest(bytes));
    const rows = historyRows([
      record('program', 'classic', { product_id: projectId, name: 'Archived', status: 'archived', config,
        program_template_id: 'double-sided', start_date: null, end_date: null }),
      record('reward_rule', rule.id, { program_id: 'classic', type: rule.type, name: 'Changed', description: null,
        priority: '1', is_active: 'false', config: JSON.stringify(rule.effectiveConfig) }),
      record('event_definition', 'sale', { name: 'Sale', type: 'purchase', description: null, config: null }),
      record('event', repeatId, { product_id: projectId, program_id: 'classic', participant_id: buyer, referral_id: null,
        business_key: metadata.orderId, event_definition_id: 'sale', occurred_at: origin.cutoverAt, status: 'failed', metadata: JSON.stringify(facts) }),
    ], time);
    await importHistory(tx, { ...batch, rows, mapping });
    await importFinance(tx, { ...batch, mapping: parseFinanceMapping(finance, digest(finance)),
      rows: financeRows([record('reward', 'issued', { participant_id: buyer, program_id: 'classic', reward_rule_id: rule.id,
        event_id: repeatId, reward_type: 'cash', amount: '3.25', currency: 'USD', status: 'approved',
        disbursed_at: null, metadata: '{"notes":"original"}' })], time) });
    await finalizeHistory(tx, mapping);
  });
  for (const patch of [{ buyerId: 'owner' }, { codeId: 'other' }, { metadata: { ...metadata, orderAmount: 101 } }])
    await expect(load({ ...approval, purchase: { ...purchase, ...patch } })).rejects.toThrow('Unresolved transfer history');
  const wrongBuyer = { ...purchase, metadata: { ...metadata, customData: { ...metadata.customData, userId: 'external-owner' } } };
  await expect(load({ ...approval, purchase: wrongBuyer }, null, 'buyer', wrongBuyer.metadata)).rejects.toThrow('Unresolved transfer history');
  await expect(load({ ...approval, credits: [] })).rejects.toThrow('Unresolved transfer history');
  await expect(load({ ...approval, credits: [credit, { ...credit, id: 'missing', ruleId: 'missing-rule' }] }))
    .rejects.toThrow('Unresolved transfer history');
  await expect(load({ ...approval, credits: [{ ...credit, ruleId: 'different' }] })).rejects.toThrow('Unresolved transfer history');
  await expect(load(approval, '{"rewardConfig":{"firstPaidOnly":true}}')).rejects.toThrow('Unresolved transfer history');
  const owned = { ...wrongBuyer, buyerId: 'owner' };
  await expect(load({ ...approval, purchase: owned }, null, 'owner', owned.metadata))
    .rejects.toThrow('Unresolved transfer history');
  await load(approval);
  const retry = (patch: object = {}) => Effect.runPromise(acceptClassic({ id: 'classic-key', issuedBy: userId,
    grant: { projectId, workspaceId, environment: 'live', programId: null, actions: ['classic'] } }, 'partner', 'purchase',
    { productId: projectId, programId: 'classic', timestamp: '2026-02-01T00:00:00Z', payload: {
      ...metadata.customData, orderId: 'original', orderAmount: 100, ...patch } }).pipe(Effect.provideService(Database, db),
    Effect.match({ onSuccess: result => result.eventId, onFailure: error => error.code })));
  const before = await db.select().from(p.commission);
  expect(before).toMatchObject([{ id: 'issued', amountMinor: 325n, initialStatus: 'approved' }]);
  expect(await retry()).toBe(repeatId);
  for (const patch of [{ userId: 'external-owner' }, { orderAmount: 101 }, { currency: 'GBP' }])
    expect(await retry(patch)).toBe('facts_conflict');
  await db.transaction(tx => disburseLegacy(tx, { kind: 'user', id: userId, workspaceId }, { projectId, id: 'issued' }));
  expect(await retry()).toBe(repeatId);
  expect(await db.select().from(p.commission)).toEqual(before);
  expect(await db.$count(p.purchase)).toBe(1);
  await db.insert(p.rule).values({ ...scope, id: 'unexpected', name: 'Extra', type: rule.type, origin: 'custom',
    config: rule.effectiveConfig, priority: 1, isActive: false });
  await db.insert(p.commission).values({ ...before[0]!, id: 'extra', ruleId: 'unexpected' });
  expect(await retry()).toBe('conflict');
  expect(await db.$count(p.commission)).toBe(2);
});

async function importSeller(status: 'active' | 'archived') {
  const { db, batch, record, projectId, userId, workspaceId } = await fixture(`${status}edition`);
  await db.insert(schema.workspaceMember).values({ workspaceId, userId, role: 'owner' });
  const at = '2025-01-03T03:04:05.001234Z';
  const scope = { projectId, programId: 'live' };
  const rewardConfig = { referrer: { basis: 'payable_amount', currency: 'USD', type: 'cash', value: 5, valueType: 'percentage' } };
  const config = { rewardConfig, selfService: { enabled: true, termsId: 'revision2' },
    serverTracking: { calculationVersion: 1, approvedAt: at, approvedBy: userId, ownershipVerified: true,
      termsFingerprint: createHash('sha256').update(JSON.stringify(rewardConfig)).digest('hex') } };
  const rule = { id: 'rwr_abcdefghijklmnopqrstuvwx', type: 'referrer_purchase_reward', priority: 1, origin: 'template' as const,
    config: { schemaVersion: 1, trigger: { event: 'purchase' }, participantType: 'referrer',
      reward: { type: 'cash', unit: 'percent', currency: 'USD', amount: 5 } } };
  const commission = { basis: 'payable_amount', rules: [{ ruleId: rule.id, priority: 1, config: rule.config }] };
  const economics = { calculationVersion: 1, currency: 'USD', firstPaidOnly: false, commission,
    buyerDiscount: { kind: 'none' }, validityDays: null };
  const program = { id: 'live', projectId, templateId: 'single-sided', mode: 'frozen' as const, revision: 1, version: 2 };
  const digest = partnerTermsFingerprint({ ...program, startDate: null, endDate: null, createdAt: new Date(at), updatedAt: new Date(at),
    name: 'Live', status, selfService: true, serverTracking: true, approvedEconomics: economics, config,
    approvedBy: userId, approvedAt: new Date(at) }, [rule]);
  const review = { approvedAt: at, approvedBy: userId, startDate: null, endDate: null, version: 2, digest,
    rewardConfig, economics, effectiveRules: [rule], confirmation: { source: 'operator' } };
  const terms = [1, 2].map(version => ({ ...scope, version, id: `revision${version}`, mode: 'frozen', fingerprint: String(version).repeat(64) }));
  const fields = { product_id: projectId, program_id: 'live' };
  const welcome = { ...scope, id: 'welcome', type: 'welcome_bonus', priority: 2, isActive: true, origin: 'custom',
    effectiveConfig: { schemaVersion: 1, trigger: { event: 'signup' }, participantType: 'referee',
      reward: { type: 'cash', amount: 25, currency: 'USD', unit: 'fixed' } } };
  const snapshot = { schemaVersion: 1, calculationVersion: 1, firstPaidOnly: false, commission,
    acceptedAt: at, offerVersion: 'a'.repeat(64), buyerDiscount: economics.buyerDiscount,
    attribution: { productId: projectId, programId: 'live', codeId: 'prior', codeValue: 'prior', referrerParticipantId: 'owner' },
    pricing: { currency: 'USD', planCode: 'base', priceVersion: '1', baseAmountMinor: 1234, discountAmountMinor: 0,
      payableAmountMinor: 1234, buyerDiscountApplicable: false, buyerDiscountReason: null } };
  const order = { ...scope, orderId: 'outstanding', version: 2, externalId: 'outside', closedAt: at, snapshot, evidence: 'accepted-order' };
  const records = [record('program', 'live', { product_id: projectId, name: 'Live', status, config: JSON.stringify(config),
    program_template_id: program.templateId, start_date: null, end_date: null }),
    record('reward_rule', welcome.id, { program_id: 'live', type: welcome.type, name: 'Signup', description: null, priority: '2',
      config: JSON.stringify(welcome.effectiveConfig), is_active: 'true' }),
    record('reward_rule', rule.id, { program_id: 'live', type: rule.type, name: 'Cash', description: null, priority: '1',
      config: JSON.stringify(rule.config), is_active: 'true' }),
    ...terms.map(t => record('program_terms', t.id, { ...fields, created_at: t.version === 2 ? at : '2025-01-02T03:04:05.001234Z',
      body: `Approved ${t.id}. `.repeat(20), terms_fingerprint: t.fingerprint, published_by: userId, start_date: null,
      end_date: null, reward_config: JSON.stringify(rewardConfig), commission: JSON.stringify(commission) })),
    ...terms.map(t => record('program_acceptance', `accepted-${t.version}`, { ...fields, participant_id: 'owner', user_id: userId,
      terms_id: t.id, created_at: at }))];
  if (status === 'archived') records.push(record('refcode', 'prior', { ...fields, participant_id: 'owner', code: 'prior', is_active: 'false' }));
  const source = batch.inventory.source;
  source.counts['public.program'] = '1';
  source.counts['public.reward_rule'] = '2';
  const bytes = Buffer.from(JSON.stringify({ sourceCatalog: source.schema, checkpoint: source.checkpoint, timeBasis: 'UTC',
    archiveRef: 'synthetic', cutoverAt: at, programs: [{ ...program, reviews: [review] }], rules: [{ ...scope, id: rule.id,
      type: rule.type, priority: 1, origin: rule.origin, isActive: true, effectiveConfig: rule.config }, welcome], terms,
    links: [], custom: [], orders: status === 'archived' ? [order] : [], acknowledgements: [], claims: [] }));
  const mapping = parseHistoryMapping(bytes, createHash('sha256').update(bytes).digest('hex'));
  await db.transaction(async tx => {
    await importHistory(tx, { ...batch, mapping, rows: historyRows(records, (source, key) => source.values[key]!) });
    await finalizeHistory(tx, mapping);
    const [live] = await tx.select().from(p.program).where(eq(p.program.id, 'live'));
    expect(await currentTermsId(tx, live!)).toBe('revision2');
  });
  expect(await db.select().from(p.rule).where(eq(p.rule.id, rule.id)))
    .toMatchObject([{ id: rule.id, priority: 1, config: { reward: { unit: 'percent', amount: 5 } } }]);
  return { db, projectId, workspaceId, userId, rule, terms, order };
}

it('currentEdition: import an enrolled F seller without reissuing the edition or losing a previous signed document', async () => {
  const { db, userId, rule, terms, workspaceId, projectId } = await importSeller('active');
  const read = (user: string | null, termsId: string) => Effect.runPromise(portalOperation(user, 'rules', { termsId })
    .pipe(Effect.provideService(Database, db), Effect.match({ onSuccess: value => value, onFailure: error => error.code })));
  for (const t of terms) {
    const document = await read(userId, t.id);
    expect(document).toMatchObject({ termsId: t.id, body: `Approved ${t.id}. `.repeat(20), version: t.version,
      effectiveRules: [{ id: rule.id, config: { reward: { amount: 5 } } }] });
    expect(await read(null, t.id)).toEqual(t.version === 2 ? document : 'not_found');
  }
  const join = (termsId: string) => Effect.runPromise(portalOperation(userId, 'join', { programId: 'live', termsId, code: 'fresh10', acceptRules: true })
    .pipe(Effect.provideService(Database, db), Effect.match({ onSuccess: value => value.code, onFailure: error => error.code })));
  expect(await join('revision1')).toBe('conflict');
  expect(await db.$count(p.code)).toBe(0);
  expect(await join('revision2')).toBe('fresh10');
  expect(await db.select({ id: p.acceptance.id, termsId: p.acceptance.termsId }).from(p.acceptance).orderBy(p.acceptance.id))
    .toEqual([{ id: 'accepted-1', termsId: 'revision1' }, { id: 'accepted-2', termsId: 'revision2' }]);
  const change = (excludedIds: string[]) => Effect.runPromise(savePartnerProgram({ kind: 'user', id: userId, workspaceId },
    { projectId, programId: 'live', revision: 1, serverTracking: true, basis: 'base_amount', excludedIds })
    .pipe(Effect.provideService(Database, db), Effect.match({ onSuccess: value => value.status, onFailure: error => error.code })));
  expect(await change([])).toBe('conflict');
  expect(await change(['welcome'])).toBe('pending_approval');
  expect(await db.select({ id: p.rule.id }).from(p.rule).where(eq(p.rule.isActive, true))).toEqual([{ id: rule.id }]);
});

it('settles an archived F order after transfer with the accepted purchase commission, never a signup bonus', async () => {
  const { db, order, userId, workspaceId, projectId, rule } = await importSeller('archived');
  const pay = () => Effect.runPromise(recordMinorPurchase({ id: 'billing', issuedBy: userId,
    grant: { projectId, workspaceId, environment: 'live', programId: order.programId, actions: ['purchase'] } },
    { productId: projectId, programId: order.programId, timestamp: '2025-01-04T00:00:00Z', payload: {
      userId: order.externalId, orderId: order.orderId, orderAmountMinor: 1234, currency: 'USD',
      customer: { name: 'Buyer', email: 'buyer@example.test' }, referralSnapshot: order.snapshot,
    } }).pipe(Effect.provideService(Database, db)));
  expect(await db.$count(p.purchase)).toBe(0);
  const ack = await pay();
  expect(ack).toMatchObject({ duplicate: false, rewards: [{ participantId: 'owner', ruleId: rule.id, amountMinor: 62 }] });
  expect(await pay()).toEqual({ ...ack, duplicate: true });
  expect(await db.$count(p.purchase)).toBe(1);
  expect(await db.$count(p.commission)).toBe(1);
});
it('cannot replace published buyer economics even when the outstanding order agrees with the replacement', async () => {
  const { db, run, batch } = await fixture('published');
  const review = batch.mapping.programs.get('frozen')!.reviews[0]!;
  const order = batch.mapping.orders[0]!;
  const original = review.economics;
  const discount = order.snapshot.buyerDiscount;
  for (const change of [{ buyerDiscount: { ...discount, percentDecimal: '50' } },
    { buyerDiscount: { ...discount, minPurchaseAmountMinor: 900 } }, { currency: 'EUR' },
    { firstPaidOnly: false }, { validityDays: 300 }, { calculationVersion: 2 }]) {
    review.economics = { ...original };
    Object.assign(review.economics, change);
    order.snapshot.buyerDiscount = change.buyerDiscount ?? discount;
    await expect(run()).rejects.toThrow('Unresolved transfer history');
    expect(await db.$count(p.programReview)).toBe(0);
    expect(await db.$count(p.orderEvidence)).toBe(0);
  }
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
  expect(await db.select().from(p.purchase).where(eq(p.purchase.id, repeatId)))
    .toMatchObject([{ eventId: repeatId, buyerId: 'buyer', currency: null, paidMinor: null, externalResourceId: 'B' }]);
  expect(await db.select().from(p.event).where(eq(p.event.id, repeatId)))
    .toMatchObject([{ businessKey: 'B', referralId: 'ref-null', definitionId: 'sale', programId: null }]);
  expect(await db.select().from(p.referral).where(eq(p.referral.id, 'ref-null')))
    .toMatchObject([{ externalId: 'external-buyer', programId: null, codeId: null, appliedCode: null }]);
  expect(await db.$count(schema.referral, eq(schema.referral.projectId, projectId))).toBe(0);
  await expect(db.update(p.event).set({ businessKey: 'new-order' }).where(eq(p.event.id, repeatId)))
    .rejects.toMatchObject({ cause: { code: '23514' } });
  expect(await db.select({ origin: p.event.transport, outcome: p.event.outcome, micros: sql<string>`to_char(${p.event.occurredAt}, 'US')` })
    .from(p.event).where(eq(p.event.id, 'claimed'))).toEqual([{ origin: 'unknown', outcome: 'unknown', micros: '001234' }]);
  expect(await db.$count(schema.event, eq(schema.event.projectId, projectId))).toBe(0);
  expect(await db.$count(p.commission)).toBe(0);
});

it('linkedDiscount: an admitted F processing record permits delivery of the original coupon only, never its cash sibling', async () => {
  const { sql: source, catalogs } = await legacyFixture(cluster, 'coupon_source', 8);
  const target = await migratedDatabase(cluster, 'coupon_target');
  const db = drizzle(target, { schema });
  const ddl = readFileSync(new URL('../scripts/transfer/receipts.sql', import.meta.url), 'utf8');
  await target`CREATE SCHEMA refref_guard`;
  await target.unsafe(ddl.slice(ddl.indexOf('CREATE TABLE'), ddl.indexOf('GRANT SELECT')));
  await source`INSERT INTO public."user"(id,name,email,email_verified) VALUES ('admin','Merchant','merchant@example.invalid',true)`;
  await source`INSERT INTO public.org(id,name,slug) VALUES ('w','Merchant','merchant')`;
  await source`INSERT INTO public.org_user(id,org_id,user_id,role) VALUES ('member','w','admin','owner')`;
  await source`INSERT INTO public.product(id,name,org_id,slug,url) VALUES ('shop','Shop','w','shop','https://shop.example.invalid/')`;
  await source`INSERT INTO public.participant(id,product_id,external_id,owner_user_id,ownership_verified_by,ownership_verified_at)
    VALUES ('owner','shop','admin','admin','admin',now()), ('buyer','shop','customer',NULL,NULL,NULL)`;
  await source`INSERT INTO public.program(id,product_id,name,program_template_id,status)
    VALUES ('program','shop','Original','single-sided','archived')`;
  const scope = { projectId: 'shop', programId: 'program' };
  const rules = [false, false, null, true, true].map((isActive, i) => ({
    ...scope, id: `rule${i}`, isActive, priority: 0, origin: i === 4 ? 'custom' : 'template',
    type: i === 4 ? 'signup_bonus' : 'referee_signup_discount',
    effectiveConfig: { schemaVersion: 1, trigger: { event: 'signup' }, participantType: 'referee',
      reward: { type: i === 4 ? 'cash' : 'discount', unit: 'fixed', amount: 10 - i, currency: 'USD' } },
  }));
  const saleRule = { ...rules[4]!, id: 'sale-rule', type: 'purchase_bonus',
    effectiveConfig: { ...rules[4]!.effectiveConfig, trigger: { event: 'purchase' } } };
  rules.push(saleRule);
  for (const r of rules) await source`INSERT INTO public.reward_rule(id,program_id,name,type,config,is_active)
    VALUES (${r.id},'program',${r.id},${r.type},${JSON.stringify(r.effectiveConfig)}::text::jsonb,${r.isActive})`;
  await source`INSERT INTO public.event_definition(id,name,type) VALUES ('signup','Signup','signup'),('sale','Sale','purchase')`;
  // The buyer signed up after this unscoped F purchase. Its original ACK
  // must survive transfer without assigning today's participant or a credit.
  const metadata = { schemaVersion: 1, source: 'api', orderId: 'sale-empty', orderAmount: 10,
    customData: { userId: 'customer', currency: 'USD' } };
  await source`INSERT INTO public.event(id,product_id,event_definition_id,business_key,status,metadata)
    VALUES ('empty','shop','sale','sale-empty','processed',${JSON.stringify(metadata)}::text::jsonb)`;
  await source`INSERT INTO public.event(id,product_id,program_id,participant_id,event_definition_id,status,metadata)
    VALUES ('proven','shop','program','owner','signup','pending','{"schemaVersion":1,"source":"api"}'),
      ('unproven','shop','program','buyer','signup','processed','{"schemaVersion":1,"source":"api"}'),
      ('declined','shop','program','buyer','signup','processed',NULL),
      ('standalone','shop','program','buyer','signup','pending','{"schemaVersion":1,"source":"api"}')`;
  await source`INSERT INTO public.reward(id,participant_id,program_id,reward_rule_id,event_id,reward_type,amount,currency,status,metadata)
    VALUES ('coupon','owner','program','rule0','proven','discount',10,'USD','approved','{"couponCode":"REF-OLD001"}'),
      ('cash','owner','program','rule4','proven','cash',6,'USD','approved',NULL),
      ('independent','buyer','program','rule4','standalone','cash',3.25,'USD','pending_disbursal',NULL),
      ('other','buyer','program','rule0','unproven','discount',10,'USD','approved','{"couponCode":"REF-OLD002"}'),
      ('unowned','buyer','program','rule4','unproven','cash',6,'USD','approved',NULL),
      ('rejected','buyer','program','rule1','declined','discount',9,'USD','rejected',NULL)`;
  await source`INSERT INTO public.reward(id,participant_id,program_id,reward_rule_id,event_id,reward_type,amount,currency,status,metadata,disbursed_at)
    VALUES ('delivered','owner','program','rule2','proven','discount',8,'USD','disbursed','{"couponCode":"REF-OLD003"}',now())`;
  // B could edit the visible status after delivery. The immutable date
  // must still exclude that sale from approval, balance and delivery.
  const sales = ['approved', 'disbursed', 'legacy', 'pending_disbursal', 'rejected'].map(key => {
    const id = `sold-${key}`, buyerId = key === 'approved' ? 'owner' : 'buyer';
    const status = key === 'legacy' ? 'approved' : key;
    const facts = { ...metadata, orderId: id, customData: { userId: buyerId === 'owner' ? 'admin' : 'customer', currency: 'USD' } };
    const disbursedAt = key === 'disbursed' || key === 'legacy' ? '2025-01-03T00:00:00.000000Z' : null;
    return { ...scope, id, profile: 'partner', transport: 'api', outcome: 'processed', evidence: `worker-${id}`,
      purchase: { buyerId, definitionId: 'sale', referralId: null, codeId: null, metadata: facts },
      credits: [{ id: `cash-${key}`, participantId: buyerId, ruleId: saleRule.id, type: 'cash',
        initial: { status, amountMinor: '600', currency: 'USD', metadata: null, disbursedAt } }] };
  });
  for (const { id, purchase, credits } of sales) {
    const { id: award, initial } = credits[0]!;
    await source`INSERT INTO public.event(id,product_id,program_id,participant_id,event_definition_id,business_key,status,metadata)
      VALUES (${id},'shop','program',${purchase.buyerId},'sale',${id},'processed',${JSON.stringify(purchase.metadata)}::text::jsonb)`;
    await source`INSERT INTO public.reward(id,participant_id,program_id,reward_rule_id,event_id,reward_type,amount,currency,status,
      created_at,disbursed_at) VALUES (${award},${purchase.buyerId},'program','sale-rule',${id},'cash',6,'USD',${initial.status},
      '2025-01-02',${initial.disbursedAt}::text::timestamp)`;
  }
  const evidence = { catalogs: { ...catalogs, target: await catalogDigest(target) }, sourceMarker: 'source', targetMarker: 'target' };
  const inspected = await inspect(source, target, evidence);
  const inventory: Inventory = { stage: 'F', timeBasis: 'UTC', blockers: [], source: inspected.source, target: inspected.target };
  const origin = { sourceCatalog: inventory.source.schema, checkpoint: inventory.source.checkpoint, timeBasis: 'UTC',
    archiveRef: 'synthetic', cutoverAt: '2099-01-01T00:00:00Z' };
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const identityBytes = Buffer.from(JSON.stringify({ ...origin, users: [{ id: 'admin', admission: 'merchant' }],
    members: [{ id: 'member', orgId: 'w', userId: 'admin', role: 'owner' }],
    projects: [{ id: 'shop', orgId: 'w', liveSlug: 'shop-live', sandboxId: 'test-shop', sandboxSlug: 'shop-test',
      customerKind: 'individual', ingress: 'partner', mixedEvidence: null, console: false, domains: [] }],
    participants: [{ id: 'owner', productId: 'shop', externalId: 'admin', ownerUserId: 'admin', origin: 'classic' },
      { id: 'buyer', productId: 'shop', externalId: 'customer', ownerUserId: null, origin: 'classic' }],
    keys: [], productUsers: [], programUsers: [] }));
  const identities = parseVerifiedMapping(identityBytes, digest(identityBytes));
  const financeBytes = Buffer.from(JSON.stringify({ ...origin, manual: [], payouts: [], acknowledgements: [] }));
  const finance = parseFinanceMapping(financeBytes, digest(financeBytes));
  const coupon = { id: 'coupon', ruleId: 'rule0', participantId: 'owner', type: 'discount' };
  const cash = { id: 'cash', ruleId: 'rule4', participantId: 'owner', type: 'cash' };
  const initial = { amountMinor: '325', currency: 'USD', status: 'pending_disbursal', disbursedAt: null, metadata: null };
  const credit = { ...cash, id: 'independent', participantId: 'buyer', initial };
  const standalone = { ...scope, id: 'standalone', profile: 'partner', transport: 'api', outcome: 'processed',
    credits: [credit], evidence: 'independent-cash-register' };
  const proof = { ...scope, id: 'proven', profile: 'partner', transport: 'web', outcome: 'processed',
    credits: [coupon, cash, { ...coupon, id: 'delivered', ruleId: 'rule2' }], evidence: 'independent-worker-record' };
  const empty = { ...standalone, id: 'empty', programId: null, credits: [], evidence: 'retained-empty-sale',
    purchase: { buyerId: null, definitionId: 'sale', referralId: null, codeId: null, metadata } };
  const document = { ...origin, programs: [{ projectId: 'shop', id: 'program', templateId: 'single-sided',
    version: 2, revision: 3, mode: 'classic', reviews: [] }], rules, terms: [], links: [], custom: [],
    acknowledgements: [], orders: [], claims: [], classicProcessing: [proof, standalone, empty, ...sales] };
  const bytes = Buffer.from(JSON.stringify(document));
  const parse = (patch: object) => {
    const changed = Buffer.from(JSON.stringify({ ...document, ...patch }));
    return parseHistoryMapping(changed, digest(changed));
  };
  const history = parseHistoryMapping(bytes, digest(bytes));
  expect(() => parse({ rules: rules.map(r => r.id === 'rule0' ? { ...r, isActive: true } : r) })).toThrow();
  for (const classicProcessing of [[proof, proof], [{ ...proof, credits: [] }], [{ ...proof, credits: [coupon, coupon] }],
    [{ ...proof, credits: [cash] }], [{ ...proof, evidence: ' ' }], [{ ...proof, outcome: 'failed' }]])
    expect(() => parse({ classicProcessing })).toThrow();
  expect(() => parseHistoryMapping(Buffer.from(JSON.stringify({ ...document, classicProcessing: [] })), digest(bytes))).toThrow();
  const snapshot = digest(bytes);
  const readOnly = 'isolation level repeatable read read only';
  const tables = extract('F').steps.at(-1)!.tables;
  const utc = sourceClock('UTC');
  await source.begin(readOnly, async src => {
    await src`SET LOCAL TIME ZONE 'UTC'`;
    const read: SourcePages = name => pages(src, name, tables, tables);
    const load = (mapping: typeof history) => db.transaction(async tx => {
      for (const name of identityTables) for await (const rows of read(name))
        await importPage(tx, snapshot, rows, record => importIdentities(tx, { inventory, rows: identityRows(rows, utc), record }, identities));
      for (const name of historyTables) for await (const page of read(name)) {
        const rows = historyRows(page, utc);
        const firstClaim = await participantClaims(tx, snapshot, rows);
        await importPage(tx, snapshot, page, record => importHistory(tx, { inventory, rows, mapping, record, firstClaim }));
      }
      for (const name of financeTables) for await (const rows of read(name))
        await importPage(tx, snapshot, rows, record => importFinance(tx, { inventory, rows: financeRows(rows, utc), mapping: finance, record }));
      await finalizeHistory(tx, mapping);
    });
    for (const patch of [{ projectId: 'other' }, { id: 'absent' }, { transport: 'api' }, { credits: [coupon] }, { credits: [coupon, cash] },
      { id: 'declined', transport: 'api', credits: [{ ...coupon, id: 'rejected', ruleId: 'rule1', participantId: 'buyer' }] },
      { credits: [{ ...coupon, id: 'other' }, ...proof.credits.slice(1)] },
      { credits: [{ ...coupon, ruleId: 'rule3' }, ...proof.credits.slice(1)] },
      { id: 'unproven', credits: [{ ...coupon, id: 'other', participantId: 'buyer' },
        { ...cash, id: 'unowned', participantId: 'buyer' }] }]) {
      await expect(load(parse({ classicProcessing: [{ ...proof, ...patch }] }))).rejects.toThrow('Unresolved transfer history');
    }
    const alteredCash = (change: object) => parse({ classicProcessing: [proof, { ...standalone,
      credits: [{ ...credit, initial: { ...initial, ...change } }] }, empty, ...sales] });
    for (const change of [{ amountMinor: '326' }, { currency: 'EUR' }, { status: 'approved' }, { metadata: { note: 'changed' } }])
      await expect(load(alteredCash(change))).rejects.toThrow('Unresolved transfer history');
    await load(history);
    const counts = (await inspect(source, target, evidence)).target.counts;
    const audit = (mapping: typeof history) => target.begin(readOnly, tx => auditProjection(tx, read,
      { identities, history: mapping, finance, snapshot, source: inventory.source.counts, target: counts }));
    expect(await audit(history)).toMatchObject({ differences: [], newPayments: 0 });
    await target.begin(readOnly, tx => auditMoney(src, tx, finance));
    await expect(audit(parse({ classicProcessing: [{ ...proof, credits: [coupon] }, standalone, empty, ...sales] }))).rejects.toThrow();
    await expect(audit(alteredCash({ amountMinor: '326' }))).rejects.toThrow();
  });
  expect(await db.select({ id: p.rule.id, active: p.rule.isActive }).from(p.rule).orderBy(p.rule.id))
    .toEqual(rules.map(r => ({ id: r.id, active: r.isActive })));
  expect(await db.select({ id: p.event.id, transport: p.event.transport, outcome: p.event.outcome, status: p.event.status })
    .from(p.event).orderBy(p.event.id)).toEqual([
    { id: 'declined', transport: 'unknown', outcome: 'unknown', status: 'processed' },
    { id: 'empty', transport: 'api', outcome: 'processed', status: 'processed' },
    { id: 'proven', transport: 'web', outcome: 'processed', status: 'pending' },
    ...sales.map(({ id }) => ({ id, transport: 'api', outcome: 'processed', status: 'processed' })),
    { id: 'standalone', transport: 'api', outcome: 'processed', status: 'pending' },
    { id: 'unproven', transport: 'unknown', outcome: 'unknown', status: 'processed' },
  ]);
  const retry = (orderAmount: number, facts = metadata, programId?: string) => Effect.runPromise(acceptClassic({ id: 'classic-key', issuedBy: 'admin',
    grant: { projectId: 'shop', workspaceId: 'w', environment: 'live', programId: null, actions: ['classic'] } }, 'partner', 'purchase',
    { productId: 'shop', programId, timestamp: '2026-02-01T00:00:00Z', payload: {
      ...facts.customData, orderId: facts.orderId, orderAmount } }).pipe(Effect.provideService(Database, db),
    Effect.match({ onSuccess: result => result.eventId, onFailure: error => error.code })));
  expect(await retry(10)).toBe('empty');
  expect(await retry(11)).toBe('facts_conflict');
  expect(await db.select().from(p.purchase).where(eq(p.purchase.eventId, 'empty')))
    .toMatchObject([{ eventId: 'empty', programId: null, buyerId: null }]);
  const actor = { workspaceId: 'w', kind: 'user' as const, id: 'admin' };
  const deliver = (id: string) => db.transaction(tx => disburseLegacy(tx, actor, { projectId: 'shop', id }));
  for (const sale of sales) {
    const { id, initial } = sale.credits[0]!;
    expect(await retry(10, sale.purchase.metadata, sale.programId)).toBe(sale.id);
    await expect(deliver(id)).rejects.toMatchObject({ code: sale.purchase.buyerId === 'owner' ? 'forbidden' : 'conflict' });
    expect(await db.transaction(tx => commissionResult(tx, { projectId: 'shop', id }))).toMatchObject({ status: initial.status });
  }
  expect(await db.$count(p.purchase)).toBe(1 + sales.length);
  for (const id of ['other', 'cash', 'unowned']) await expect(deliver(id)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(deliver('delivered')).rejects.toMatchObject({ code: 'conflict' });
  await deliver('coupon');
  await expect(deliver('coupon')).rejects.toMatchObject({ code: 'conflict' });
  expect(await db.transaction(tx => commissionResult(tx, { projectId: 'shop', id: 'coupon' }))).toMatchObject({ status: 'disbursed' });
  expect(await db.transaction(tx => wallet(tx, 'shop', 'owner', 'USD'))).toMatchObject({ availableMinor: 1200n });
  expect(await db.select().from(p.commission).where(eq(p.commission.id, 'coupon')))
    .toMatchObject([{ ruleId: 'rule0', eventId: 'proven', metadata: { couponCode: 'REF-OLD001' } }]);
  const approve = (id: string) => db.transaction(tx => decideCommission(tx, actor, { projectId: 'shop', id, status: 'approved' }));
  await expect(approve('cash-legacy')).rejects.toMatchObject({ code: 'conflict' });
  await expect(deliver('independent')).rejects.toMatchObject({ code: 'conflict' });
  expect(await db.transaction(tx => wallet(tx, 'shop', 'buyer', 'USD'))).toMatchObject({ availableMinor: 600n });
  await approve('independent');
  expect(await db.transaction(tx => wallet(tx, 'shop', 'buyer', 'USD'))).toMatchObject({ availableMinor: 925n });
  await deliver('independent');
  await expect(deliver('independent')).rejects.toMatchObject({ code: 'conflict' });
  expect(await db.transaction(tx => commissionResult(tx, { projectId: 'shop', id: 'independent' })))
    .toMatchObject({ status: 'disbursed', payoutManaged: false });
  expect(await db.$count(p.commission)).toBe(7 + sales.length);
  expect(await db.$count(schema.rewardFulfillment)).toBe(0);
});

it('historyIsEvidenceNotReplay: mismatched participant claim rolls back all pages and order ownership', async () => {
  const { db, batch, run } = await fixture('contradiction');
  batch.mapping.claims[0]!.buyerId = 'owner';
  await expect(run()).rejects.toThrow('Unresolved transfer history');
  for (const table of [p.program, p.code, p.acceptance, p.event, p.purchase, p.firstClaim, p.resourceOwner, p.commission])
    expect(await db.$count(table)).toBe(0);
  batch.mapping.claims[0]!.buyerId = 'buyer';
  batch.firstClaim = async () => repeatId;
  await expect(run()).rejects.toThrow('Unresolved transfer history');
  expect(await db.$count(p.program)).toBe(0);
  expect(await db.$count(p.resourceOwner)).toBe(0);
});

it('an unpaid order must fit the payment wire and keep its accepted rule in the same program, even after archival', async () => {
  const { batch } = await fixture('unpaid');
  const { mapping } = batch;
  const order = mapping.orders[0]!;
  const config = { schemaVersion: 1, trigger: { event: 'purchase' }, participantType: 'referrer',
    conditions: { firstPaidOnly: true }, reward: { type: 'cash', amount: 1, unit: 'fixed', currency: 'USD' } };
  const commission = { basis: 'payable_amount', rules: [{ ruleId: 'accepted', priority: 1, config }] };
  const rule = { id: 'accepted', projectId: order.projectId, programId: order.programId, origin: 'custom',
    type: 'purchase_bonus', priority: 1, isActive: false, effectiveConfig: config };
  const parse = (patch: object, rules = [rule]) => {
    const bytes = Buffer.from(JSON.stringify({ ...mapping, programs: [...mapping.programs.values()], rules,
      terms: [], links: [], custom: [], acknowledgements: [], classicProcessing: [],
      orders: [{ ...order, snapshot: { ...order.snapshot, commission }, ...patch }] }));
    return parseHistoryMapping(bytes, createHash('sha256').update(bytes).digest('hex'));
  };
  expect(parse({}).orders[0]!.snapshot.commission).toEqual(commission);
  for (const patch of [{ orderId: 'order with spaces' }, { externalId: 'X'.repeat(201) }])
    expect(() => parse(patch)).toThrow('Unresolved transfer history');
  for (const rules of [[], [{ ...rule, programId: 'classic' }]])
    expect(() => parse({}, rules)).toThrow('Unresolved transfer history');
});
