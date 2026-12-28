import { createHash } from 'node:crypto';
import { partnerSchema as p, schema, settlementSchema as s } from '@refref/coredb';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { expect, it } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { createTenantWorld, createWorkspaceProject, migratedDatabase } from '../../coredb/test/tenant-world.js';
import { apiSource } from '../src/service.js';
import { wallet } from '../src/partner/settlement.js';
import { auditMoney, financeRows, financeTables, importFinance, parseFinanceMapping, type FinanceBatch } from '../src/transfer/finance.js';
import { extract, pages } from '../src/transfer/preflight.js';
import { sourceClock } from '../src/transfer/source-time.js';
import { legacyFixture } from './transfer-source.js';

const readOnly = 'isolation level repeatable read read only';
const at = '2025-01-03T02:03:04.001234Z';
const end = '2025-01-03T02:03:05.001234Z';
const mapping = (data: unknown) => {
  const bytes = Buffer.from(JSON.stringify(data));
  return parseFinanceMapping(bytes, createHash('sha256').update(bytes).digest('hex'));
};

it('cashAtCutover: signed manual history, frozen multi-rule ACK, debt and active reservations survive without execution', async ({ onTestFinished }) => {
  const cluster = await startPostgres();
  onTestFinished(() => cluster.close());
  const { sql: src, catalogs } = await legacyFixture(cluster, 'finance_source', 8);
  const dst = await migratedDatabase(cluster, 'finance_target');
  const db = drizzle(dst, { schema });
  const { users } = await createTenantWorld(dst);
  const { projectId } = await createWorkspaceProject(dst, 'finance');
  const user = users.ownerA.userId, operator = users.adminA.userId;
  const account = { projectId, participantId: 'owner', currency: 'USD' as const };
  const programId = 'historic';
  const scope = { projectId, programId };
  const recipient = { name: 'Recipient', details: 'old account', providedBy: user, providedAt: '2025-01-03T02:03:04.002Z' };
  const current = { ...recipient, details: 'new account' };
  const requested = { status: 'requested', actorId: user, at: recipient.providedAt };
  const processing = { status: 'processing', actorId: operator, at: '2025-01-03T02:03:04.003Z' };
  const completed = { status: 'completed', actorId: operator, at: '2025-01-03T02:03:05.002Z' };
  const rules = [1, 2].map(n => ({ ruleId: `rule-${n}`, priority: n, config: { schemaVersion: 1,
    participantType: 'referrer', trigger: { event: 'purchase' }, reward: { type: 'cash', amount: n, unit: 'fixed', currency: 'USD' } } }));
  const snapshot = { schemaVersion: 1, calculationVersion: 1, acceptedAt: at, offerVersion: 'a'.repeat(64), firstPaidOnly: false,
    attribution: { productId: projectId, programId, codeId: 'code', codeValue: 'old', referrerParticipantId: 'owner' },
    buyerDiscount: { kind: 'none' }, commission: { basis: 'base_amount', rules }, pricing: { currency: 'USD', planCode: 'base',
      priceVersion: 'v1', baseAmountMinor: 999, discountAmountMinor: 0, payableAmountMinor: 999,
      buyerDiscountApplicable: false, buyerDiscountReason: null } };
  const metadata = { schemaVersion: 2, source: 'api', orderId: 'order', orderAmountMinor: 999, currency: 'USD', referralSnapshot: snapshot };
  const rewards = rules.map(({ ruleId, config }, i) => ({ ruleId, config, id: `earned-${i}`, participantId: 'owner',
    type: 'cash', currency: 'USD', amountMinor: (i + 1) * 100 }));
  const ack = { success: true, message: 'Purchase tracked successfully.', productId: projectId, programId, orderId: 'order',
    codeId: 'code', eventId: 'sale', customerExternalId: 'outside', participantId: 'buyer', referralId: 'ref',
    referrerParticipantId: 'owner', rewards, rewardIds: ['earned-0', 'earned-1'], duplicate: true };
  const debtId = 'rwd_abcdefghijklmnopqrstuvwx';
  const processingId = 'pay_abcdefghijklmnopqrstuvwx';
  const payouts = ['requested', 'processing', 'completed', 'rejected'].map(status => ({ ...account, id: status === 'processing' ? processingId : status, status,
    amountMinor: '100', evidence: `ledger-${status}`, assignedTo: status === 'requested' ? null : operator,
    executionNamespace: status === 'requested' ? null : 'bank', externalReference: status === 'completed' ? 'wire' : null,
    outcome: status === 'completed' ? 'paid-no-refund' : 'unexecuted' }));
  const manual = ([[debtId, '-1'], ['coupon', null], ['paid', '456']] as const).map(([id, amountMinor]) => ({ ...account, programId, id,
    currency: id === 'coupon' ? null : 'USD', amountMinor, evidence: `manual-${id}` }));
  const document = { timeBasis: 'UTC', cutoverAt: '2025-01-04T00:00:00Z', sourceCatalog: catalogs.F!, checkpoint: '4:5:',
    archiveRef: 'synthetic', manual, payouts, acknowledgements: [{ id: 'sale', evidence: 'recovered-ack', ack }] };
  const finance = mapping(document);
  await src`INSERT INTO public."user"(id,name,email,email_verified) VALUES (${user},'Owner','owner@example.invalid',true),
    (${operator},'Operator','operator@example.invalid',true)`;
  await src`INSERT INTO public.product(id,name,slug) VALUES (${projectId},'Shop','shop')`;
  await src`INSERT INTO public.participant(id,product_id,external_id,owner_user_id,ownership_verified_by,ownership_verified_at)
    VALUES ('owner',${projectId},'partner',${user},${user},${at}::text::timestamptz),('buyer',${projectId},'outside',null,null,null)`;
  await src`UPDATE public.participant SET payout_recipient=${JSON.stringify(current)}::text::jsonb WHERE id='owner'`;
  await src`INSERT INTO public.program(id,product_id,program_template_id,name,status) VALUES (${programId},${projectId},'single-sided','Old','archived')`;
  await src`INSERT INTO public.refcode(id,product_id,program_id,participant_id,code) VALUES ('code',${projectId},${programId},'owner','old')`;
  await src`INSERT INTO public.referral(id,product_id,program_id,referrer_id,external_id,refcode_id,applied_code)
    VALUES ('ref',${projectId},${programId},'owner','outside','code','old')`;
  await src`INSERT INTO public.event_definition(id,name,type) VALUES ('paid','Sale','purchase')`;
  await src`INSERT INTO public.event(id,product_id,program_id,participant_id,referral_id,event_definition_id,business_key,status,metadata,occurred_at)
    VALUES ('sale',${projectId},${programId},'buyer','ref','paid','order','processed',${JSON.stringify(metadata)}::text::jsonb,${end}::text::timestamptz)`;
  for (const { id, ruleId, amountMinor, config } of rewards) {
    await src`INSERT INTO public.reward_rule(id,program_id,name,type,config) VALUES (${ruleId},${programId},${ruleId},'custom',${JSON.stringify(config)}::text::jsonb)`;
    await src`INSERT INTO public.reward(id,created_at,updated_at,participant_id,program_id,reward_rule_id,event_id,reward_type,amount,currency,status,metadata)
      VALUES (${id},${at}::text::timestamp,${end}::text::timestamp,'owner',${programId},${ruleId},'sale','cash',${amountMinor}::numeric/100,'USD','approved',
        '{"schemaVersion":1,"notes":"Generated from Sale event"}')`;
  }
  await src`INSERT INTO public.reward(id,created_at,updated_at,participant_id,program_id,reward_type,amount,currency,status,disbursed_at,metadata)
    VALUES (${debtId},${at}::text::timestamp,${end}::text::timestamp,'owner',${programId},'cash',-0.01,'USD','approved',NULL,NULL),
    ('coupon',${at}::text::timestamp,${end}::text::timestamp,'owner',${programId},'discount',NULL,NULL,'approved',NULL,'{"couponCode":"REF-Z"}'),
    ('paid',${at}::text::timestamp,${end}::text::timestamp,'owner',${programId},'cash',4.56,'USD','disbursed',${end}::text::timestamp,NULL)`;
  for (const row of payouts) {
    const done = row.status === 'completed';
    const audit = [requested, ...(row.assignedTo ? [processing] : []), ...(done ? [completed] : []),
      ...(row.status === 'rejected' ? [{ ...completed, status: 'rejected', reason: 'cancelled' }] : [])];
    await src`INSERT INTO public.payout(id,created_at,updated_at,participant_id,product_id,amount_minor,currency,status,idempotency_key,
      requested_by,assigned_to,confirmed_by,recipient,execution_method,provider,execution_namespace,external_reference,confirmation_key,completed_at,audit)
      VALUES (${row.id},${at}::text::timestamp,${end}::text::timestamp,'owner',${projectId},100,'USD',${row.status},${row.id},${user},${row.assignedTo},${done ? operator : null},
        ${JSON.stringify(recipient)}::text::jsonb,${row.assignedTo ? 'manual' : null},${row.assignedTo ? 'manual' : null},${row.executionNamespace},
        ${row.externalReference},${done ? 'key' : null},${done ? end : null}::text::timestamptz,${JSON.stringify(audit)}::text::jsonb)`;
  }
  await db.insert(p.projectPolicy).values({ projectId, ingress: 'partner', customerKind: 'individual' });
  for (const [id, externalId] of [['buyer', 'outside'], ['owner', 'partner']] as const)
    await db.insert(schema.participant).values({ id, externalId, projectId, kind: 'individual', provenance: { principal: 'system:transfer', operation: 'import' } });
  await db.insert(p.owner).values({ projectId, participantId: 'owner', userId: user, verifiedBy: user });
  await db.insert(s.payoutRecipient).values({ projectId, participantId: 'owner', recipient: current });
  await db.insert(p.program).values({ id: programId, projectId, templateId: 'single-sided', mode: 'frozen', name: 'Old', status: 'archived' });
  for (const { ruleId, config } of rules)
    await db.insert(p.rule).values({ ...scope, id: ruleId, config, name: ruleId, type: 'custom', origin: 'custom' });
  await db.insert(p.code).values({ ...scope, id: 'code', participantId: 'owner', code: 'old' });
  await db.insert(p.referral).values({ ...scope, id: 'ref', referrerId: 'owner', codeId: 'code', appliedCode: 'old', externalId: 'outside' });
  await db.insert(p.eventDefinition).values({ id: 'paid', type: 'purchase', name: 'Sale' });
  const source = { schema: catalogs.F!, checkpoint: document.checkpoint, bytes: '0', version: 160000, counts: { 'public.reward': '5', 'public.payout': '4' } };
  const inventory: FinanceBatch['inventory'] = { source, target: { ...source, counts: {} }, timeBasis: 'UTC', stage: 'F', blockers: [] };
  const tables = extract('F').steps.at(-1)!.tables;
  const load = (map: typeof finance) => src.begin(readOnly, async reader => db.transaction(async tx => {
    await reader`SET LOCAL TIME ZONE 'UTC'`;
    const receipts: string[] = [];
    await tx.insert(p.event).values({ ...scope, id: 'sale', definitionId: 'paid', participantId: 'buyer', referralId: 'ref', codeId: 'code',
      mode: 'frozen', profile: 'partner', transport: 'api', outcome: 'processed', status: 'processed', businessKey: 'order',
      occurredAt: sql`${end}::timestamptz`, metadata, ruleSnapshot: { rules, revision: 1, inputTimestamp: end } });
    await tx.insert(p.purchase).values({ ...scope, id: 'sale', eventId: 'sale', buyerId: 'buyer', mode: 'frozen', paidMinor: 999n,
      currency: 'USD', sourceNamespaceId: (await apiSource(tx, projectId)).id, resourceType: 'order', externalResourceId: 'order' });
    for (const table of financeTables) for await (const page of pages(reader, table, tables, tables))
      await importFinance(tx, { inventory, rows: financeRows(page, sourceClock('UTC')), mapping: map,
        async record(owner, entry) {
          expect(owner).toBe(tx);
          const proof = manual.find(item => item.id === entry.sourceId);
          expect(entry.detail).toEqual({ projectId, targetId: entry.sourceId, archiveRef: document.archiveRef,
            ...(proof && { manualEvidence: proof.evidence }) });
          receipts.push(entry.sourceId);
        } });
    return receipts.sort();
  }));
  const audit = (map = finance) => src.begin(readOnly, reader => dst.begin(readOnly, target => auditMoney(reader, target, map)));
  await expect(audit()).rejects.toThrow();
  await expect(load(mapping({ ...document, manual: manual.slice(1) }))).rejects.toThrow('Unresolved transfer finance');
  await expect(load(mapping({ ...document, payouts: payouts.map(r => r.status === 'processing' ? { ...r, assignedTo: user } : r) })))
    .rejects.toThrow('Unresolved transfer finance');
  expect(await db.$count(p.commission)).toBe(0);
  expect(await load(finance)).toEqual(['completed', 'coupon', debtId, 'earned-0', 'earned-1', 'paid', processingId, 'rejected', 'requested'].sort());
  await audit();
  expect(await db.transaction(tx => wallet(tx, projectId, 'owner', 'USD'))).toEqual({ eligibleMinor: 299n, reservedMinor: 200n, completedMinor: 100n, availableMinor: -1n });
  expect(await db.$count(s.payoutAction)).toBe(9);
  expect(await db.select().from(s.payoutRecipient)).toEqual([{ projectId, participantId: 'owner', recipient: current }]);
  expect(await db.$count(schema.rewardFulfillment)).toBe(0);
  expect(await dst`SELECT participant_id,amount_minor::text AS minor,initial_status FROM partner.commission WHERE id=${debtId}`)
    .toEqual([{ participant_id: 'owner', minor: '-1', initial_status: 'approved' }]);
  expect(await dst`SELECT status,assigned_to,execution_namespace,recipient,amount_minor::text AS minor FROM partner.payout WHERE id=${processingId}`)
    .toEqual([{ status: 'processing', assigned_to: operator, execution_namespace: 'bank', recipient, minor: '100' }]);
  expect(await dst`SELECT status,external_reference,payment_and_no_refund_verified,transfer_not_executed_verified FROM partner.payout ORDER BY status`)
    .toEqual(['completed', 'processing', 'rejected', 'requested'].map(status => ({
      status, external_reference: status === 'completed' ? 'wire' : null, payment_and_no_refund_verified: status === 'completed' ? true : null,
      transfer_not_executed_verified: status === 'rejected' ? true : null,
    })));
  for (const patch of [{ referralId: 'elsewhere' }, { rewardIds: ['earned-1', 'earned-1'] }, { rewards: [{ ...rewards[0], amountMinor: 101 }, rewards[1]] }]) {
    const changed = mapping({ ...document, acknowledgements: [{ id: 'sale', evidence: 'recovered-ack', ack: { ...ack, ...patch } }] });
    await expect(audit(changed)).rejects.toThrow();
  }
  await expect(audit(mapping({ ...document, acknowledgements: [] }))).rejects.toThrow('Unresolved transfer finance');
  // The totals and observed ACK still match, but a replay would reject
  // the retained credits against the renamed definition.
  await src`UPDATE public.event_definition SET name='Renamed' WHERE id='paid'`;
  await expect(audit()).rejects.toThrow('Unresolved transfer finance');
  await src`UPDATE public.event_definition SET name='Sale' WHERE id='paid'`;
  await src`UPDATE public.participant SET payout_recipient=${JSON.stringify(recipient)}::text::jsonb WHERE id='owner'`;
  await expect(audit()).rejects.toThrow('Unresolved transfer finance');
  await src`UPDATE public.participant SET payout_recipient=${JSON.stringify(current)}::text::jsonb WHERE id='owner'`;
  await audit();
  await src`UPDATE public.reward SET amount=amount+CASE id WHEN 'earned-0' THEN 0.01 ELSE -0.01 END WHERE event_id='sale'`;
  await expect(audit()).rejects.toThrow('Unresolved transfer finance');
});
