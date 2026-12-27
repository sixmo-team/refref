import { createHash } from 'node:crypto';
import { partnerSchema as p, schema, settlementSchema as s, verifiedPerson } from '@refref/coredb';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { migratedDatabase } from '../../coredb/test/tenant-world.js';
import { identityRows, importIdentities, parseVerifiedMapping, type IdentityBatch } from '../src/transfer/identities.js';
import type { SourceRecord } from '../src/transfer/preflight.js';

let cluster: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => { cluster = await startPostgres(); });
afterAll(async () => { await cluster?.close(); });

const at = '2025-01-01T00:00:00.123456Z';
const expires = '2026-01-01T00:00:00.123456Z';
const portalId = 'usr_abcdefghijklmnopqrstuvwx';
const source = (table: string, id: string, values: SourceRecord['values'] = {}): SourceRecord => ({
  table: `public.${table}`, id, columns: {}, absent: [], values: { id, created_at: at, updated_at: at, ...values },
});
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Synthetic domain input, not a preflight or admission substitute. Never
// install a journal, mount an approval or send fixture evidence to inspect.
function fixture() {
  const many = Array.from({ length: 101 }, (_, i) => String(i));
  const users = [
    { id: 'merchant', admission: 'merchant' }, { id: portalId, admission: 'portal' }, { id: 'svc', admission: 'service' },
    { id: 'banned', admission: 'portal' }, { id: 'elapsed', admission: 'portal' }, { id: 'unverified', admission: 'portal' },
    ...many.map(i => ({ id: `teammate-${i}`, admission: 'merchant' })),
  ];
  const members = many.map(id => ({ id: `m${id}`, orgId: `w${id}`, userId: 'merchant', role: id === '0' ? 'owner' : 'member' }));
  members.push({ id: 'service', userId: 'svc', orgId: 'w0', role: 'member' });
  members.push(...many.map(i => ({ id: `team-${i}`, userId: `teammate-${i}`, orgId: 'w0', role: 'member' })));
  const projects = ['shop', 'console'].map((id, i) => ({ id, orgId: `w${i}`, liveSlug: `${id}-live`,
    sandboxId: `${id}-sandbox`, sandboxSlug: `${id}-test`, ingress: 'partner', customerKind: i ? 'individual' : 'group',
    console: i === 1, mixedEvidence: null, domains: [] }));
  const participants = [
    { id: 'buyer', productId: 'shop', externalId: 'opaque', origin: 'tenant', ownerUserId: null },
    { id: 'affiliate', productId: 'shop', externalId: 'merchant', origin: 'classic', ownerUserId: 'merchant' },
    { id: 'embedded', productId: 'console', externalId: 'merchant', origin: 'console', ownerUserId: 'merchant' },
  ];
  const keys = many.map(i => ({ id: `key-${i}`, referenceId: 'svc', orgId: 'w0', productId: null, programId: null,
    action: 'reissue', rotationRef: null, enabled: true, expiresAt: expires }));
  const document = { sourceCatalog: 'f'.repeat(64), checkpoint: '1:1:', timeBasis: 'UTC', archiveRef: 'fixture-only', cutoverAt: at,
    users, members, projects, participants, keys, productUsers: [], programUsers: [] };
  const recipient = { name: 'Synthetic', details: 'private value', providedBy: 'merchant', providedAt: at };
  const records = [
    ...users.map(({ id }) => source('user', id, { name: id, email: `${id}@example.invalid`, email_verified: String(id !== 'unverified'),
      image: null, role: id === 'svc' ? 'service' : 'user', banned: String(id === 'elapsed' || id === 'banned'),
      ban_reason: null, ban_expires: id === 'elapsed' ? '2024-01-01T12:00:00Z' : null })),
    source('account', 'a', { provider_id: 'credential', account_id: 'merchant', user_id: 'merchant', password: 'discard' }),
    source('account', 'b', { provider_id: 'google', account_id: 'google-sub', user_id: 'merchant', access_token: 'discard' }),
    ...many.map(i => source('org', `w${i}`, { name: `Company ${i}`, slug: `company-${i}`, logo: null, metadata: null })),
    ...members.map(m => source('org_user', m.id, { user_id: m.userId, org_id: m.orgId, role: m.role })),
    ...projects.map(project => source('product', project.id, { org_id: project.orgId, slug: `Old_${project.id}`, name: project.id,
      logo: null, url: 'https://example.invalid/', app_type: 'saas', use_case: 'referrals,affiliates', payment_provider: null,
      onboarding_completed: 'false', onboarding_step: '2',
      metadata: project.id === 'shop' ? '{"targetAudience":"professional","private":"discard"}' : 'private value' })),
    source('product_secret', 'old', { product_id: 'shop', client_secret: 'discard' }),
    ...many.map(i => source('invitation', `invite-${i}`, { organization_id: 'w0', product_id: null, role: 'member',
      status: ['pending', 'accepted', 'rejected', 'canceled'][Number(i) % 4]!, inviter_id: 'merchant', expires_at: expires,
      email: `invite${i}@example.invalid` })),
    ...keys.map(k => source('apikey', k.id, { reference_id: 'svc', key: 'discard', enabled: 'true', config_id: 'default',
      expires_at: k.expiresAt, metadata: '{"organizationId":"w0"}', permissions: '{"w0":["full_access"]}',
      rate_limit_enabled: 'true', rate_limit_max: '120', rate_limit_time_window: '60000' })),
    source('session', 'old-session', { token: 'discard', impersonated_by: 'merchant' }), source('verification', 'v', { value: 'discard' }),
    ...participants.map(row => source('participant', row.id, { product_id: row.productId, external_id: row.externalId,
      owner_user_id: row.ownerUserId, ownership_verified_by: row.ownerUserId, ownership_verified_at: row.ownerUserId ? at : null,
      ownership_evidence: null, first_purchase_event_id: null, name: null, email: 'merchant@example.invalid',
      payout_recipient: row.id === 'affiliate' ? JSON.stringify(recipient) : null })),
  ];
  return { ...identityBatch(records, document), document, recipient };
}

function identityBatch(records: SourceRecord[], document: { sourceCatalog: string; checkpoint: string; timeBasis: string }) {
  const counts: Record<string, string> = {};
  for (const table of ['user', 'org_user', 'product', 'product_user', 'program_user', 'participant', 'apikey'])
    counts[`public.${table}`] = String(records.filter(r => r.table === `public.${table}`).length);
  const summary = { schema: document.sourceCatalog, checkpoint: document.checkpoint, counts, version: 160000, bytes: '0' };
  const receipts: Parameters<IdentityBatch['record']>[1][] = [];
  const batch: IdentityBatch = {
    inventory: { source: summary, target: { ...summary, counts: {} }, stage: 'F', timeBasis: document.timeBasis, blockers: [] },
    rows: identityRows(records, (record, field) => record.values[field]!),
    async record(_tx, entry) { receipts.push(entry); },
  };
  const mapping = () => {
    const bytes = Buffer.from(JSON.stringify(document));
    return parseVerifiedMapping(bytes, digest(bytes));
  };
  return { batch, mapping, receipts };
}

it('doNotInferOwner: transfer keeps every grant and expiry but no service grants, auth material, or notifications', async () => {
  const db = drizzle(await migratedDatabase(cluster, 'transfer_people'), { schema });
  const { batch, mapping, receipts, document, recipient } = fixture();
  await db.transaction(tx => importIdentities(tx, batch, mapping()));
  expect((await db.select({ id: schema.workspaceMember.id }).from(schema.workspaceMember)).map(m => m.id).sort())
    .toEqual(document.members.filter(m => m.userId !== 'svc').map(m => m.id).sort());
  expect(await db.select().from(p.owner)).toMatchObject(expect.arrayContaining([
    expect.objectContaining({ projectId: 'shop', participantId: 'affiliate', userId: 'merchant' }),
    expect.objectContaining({ projectId: 'console', participantId: 'embedded', userId: 'merchant' }),
  ]));
  expect(await db.select().from(p.owner).where(eq(p.owner.participantId, 'buyer'))).toEqual([]);
  expect(await db.select().from(p.identity).where(eq(p.identity.participantId, 'buyer'))).toMatchObject([{ kind: 'group', origin: 'tenant' }]);
  expect(await db.select().from(s.payoutRecipient)).toEqual([{ projectId: 'shop', participantId: 'affiliate', recipient }]);
  expect(await db.select().from(schema.participant).where(eq(schema.participant.id, 'buyer')))
    .toMatchObject([{ provenance: { principal: 'system:transfer', operation: 'import' } }]);
  for (const table of [schema.apikey, schema.invitation, schema.session, schema.verification, schema.webhookEvent])
    expect(await db.select({ id: table.id }).from(table)).toEqual([]);
  for (const link of await db.select().from(schema.account))
    expect(link).toMatchObject({ password: null, accessToken: null, refreshToken: null, idToken: null, scope: null });
  expect(await db.select({ id: schema.account.id }).from(schema.account).orderBy(schema.account.id)).toEqual([{ id: 'a' }, { id: 'b' }]);
  const pairs = await db.select().from(schema.project);
  expect(pairs.find(row => row.id === 'shop')?.metadata).toBe(JSON.stringify({ refref: { appType: 'saas', useCase: 'referrals,affiliates',
    paymentProvider: null, onboardingCompleted: false, onboardingStep: 2 }, targetAudience: 'professional' }));
  expect(JSON.parse(pairs.find(row => row.id === 'console')!.metadata!)).not.toHaveProperty('targetAudience');
  expect(pairs.find(row => row.id === 'shop-sandbox')).toMatchObject({ liveProjectId: 'shop', environment: 'sandbox', metadata: null });
  const secrets = await db.select().from(schema.projectSecrets);
  expect(new Set(secrets.map(row => row.clientId)).size).toBe(4);
  expect(new Set(secrets.map(row => row.clientSecret)).size).toBe(4);
  expect(secrets.some(row => row.clientSecret === 'discard')).toBe(false);
  const keys = receipts.filter(row => row.sourceTable === 'public.apikey');
  expect(keys.map(row => row.sourceId)).toEqual(document.keys.map(key => key.id));
  expect(keys[100]).toMatchObject({ disposition: 'revoked', detail: { expiresAt: expires, remainingSeconds: 31536000, orgId: 'w0' } });
  expect(receipts.filter(row => row.sourceTable === 'public.invitation').map(row => row.sourceId))
    .toEqual(Array.from({ length: 101 }, (_, i) => `invite-${i}`));
  expect(receipts.find(row => row.sourceId === 'invite-100')?.detail.requiresAdminReview).toBe(true);
  expect(JSON.stringify(receipts)).not.toMatch(/discard|example.invalid|private value/);
});

it('identityIsNotAnAddress: ban expiry is not a lift, portal is not a merchant, and protected IDs cannot rekey', async () => {
  const db = drizzle(await migratedDatabase(cluster, 'transfer_status'), { schema });
  const { batch, mapping, document } = fixture();
  await db.transaction(tx => importIdentities(tx, batch, mapping()));
  const admitted = await db.select().from(p.consoleAdmission).where(eq(p.consoleAdmission.enabled, true));
  expect(admitted.map(row => row.userId).sort()).toEqual(document.users.filter(u => u.admission === 'merchant').map(u => u.id).sort());
  for (const user of ['svc', 'banned', 'elapsed', 'unverified']) expect(await verifiedPerson(db, user)).toBe(false);
  for (const user of ['merchant', portalId]) expect(await verifiedPerson(db, user)).toBe(true);
  expect(await db.select().from(p.accountState).where(eq(p.accountState.userId, 'elapsed')))
    .toMatchObject([{ banned: true, service: false, banExpires: new Date('2024-01-01T12:00:00Z') }]);
  expect(await db.execute(sql`select to_char(verified_at at time zone 'UTC', 'US') as micros from partner.owner where participant_id='embedded'`))
    .toMatchObject([{ micros: '123456' }]);
  for (const [projectId, participantId, kind, previousExternalId] of [['shop', 'buyer', 'group', 'opaque'], ['console', 'embedded', 'individual', 'merchant']] as const)
    await expect(db.insert(schema.participantRekey).values({ projectId, participantId, kind, previousExternalId,
      newExternalId: 'renamed', principal: 'user:merchant' })).rejects.toThrow();
});

it('rejects unapproved bytes, duplicate decisions, ambiguous roles and stale preflight without a partial import', async () => {
  const db = drizzle(await migratedDatabase(cluster, 'transfer_conflicts'), { schema });
  const { batch, mapping, document } = fixture();
  const bytes = Buffer.from(JSON.stringify(document));
  expect(() => parseVerifiedMapping(bytes, '0'.repeat(64))).toThrow();
  const extra = Buffer.from(JSON.stringify({ ...document, password: 'discard' }));
  expect(() => parseVerifiedMapping(extra, digest(extra))).toThrow();
  document.users.push(document.users[0]!);
  expect(mapping).toThrow();
  document.users.pop();
  batch.inventory.blockers.push('TIME_BASIS');
  await expect(db.transaction(tx => importIdentities(tx, batch, mapping()))).rejects.toThrow();
  batch.inventory.blockers.pop();
  document.members[0]!.role = 'member';
  await expect(db.transaction(tx => importIdentities(tx, batch, mapping()))).rejects.toThrow();
  expect(await db.select().from(schema.user)).toEqual([]);
  expect(await db.select().from(schema.workspace)).toEqual([]);
});

it('legacy identifiers survive on Live, not as credentials or elevated workspace roles', async () => {
  const { signHandoff, verifyHandoff } = await import('../src/tokens.js');
  const db = drizzle(await migratedDatabase(cluster, 'transfer_prefixed'), { schema });
  const legacy = (prefix: string) => `${prefix}_0123456789abcdefghijklmn`;
  const userId = legacy('usr'), orgId = legacy('org'), productId = legacy('prd'), participantId = legacy('prt');
  const sandboxId = 'new-sandbox', slug = 'original-store', metadata = '{"region":"west"}';
  const document = {
    sourceCatalog: 'f'.repeat(64), checkpoint: '1:1:', timeBasis: 'UTC', archiveRef: 'legacy', cutoverAt: at,
    users: [{ id: userId, admission: 'merchant' }],
    members: [{ id: legacy('ou'), userId, orgId, role: 'member' }],
    projects: [{ id: productId, orgId, liveSlug: slug, sandboxId, sandboxSlug: 'store-test', customerKind: 'group',
      ingress: 'partner', console: false, mixedEvidence: null, domains: [] }],
    productUsers: [{ id: legacy('pu'), userId, productId, role: 'admin', workspaceRole: 'member' }], programUsers: [],
    participants: [{ id: participantId, productId, origin: 'classic', externalId: userId, ownerUserId: userId }],
    keys: [{ id: legacy('key'), referenceId: userId, orgId, productId: null, programId: null,
      enabled: true, expiresAt: expires, action: 'retire', rotationRef: null }],
  };
  const { batch, mapping, receipts } = identityBatch([
    source('user', userId, { name: 'Owner', email: 'legacy@example.test', email_verified: 'true', image: null,
      role: 'user', banned: 'false', ban_reason: null, ban_expires: null }),
    source('account', legacy('acc'), { provider_id: 'google', user_id: userId, account_id: 'existing', access_token: 'discard' }),
    source('org', orgId, { name: 'Old store', slug, metadata, logo: null }),
    source('org_user', legacy('ou'), { org_id: orgId, user_id: userId, role: 'member' }),
    source('product', productId, { org_id: orgId, slug, name: 'Store', url: null, logo: null, app_type: null, use_case: null,
      payment_provider: null, onboarding_completed: 'true', onboarding_step: '2' }),
    source('product_user', legacy('pu'), { product_id: productId, user_id: userId, role: 'admin' }),
    source('participant', participantId, { product_id: productId, name: null, email: null, external_id: userId,
      first_purchase_event_id: null, owner_user_id: userId, ownership_verified_by: userId, ownership_verified_at: at,
      ownership_evidence: null, payout_recipient: null }),
    source('invitation', legacy('inv'), { organization_id: orgId, product_id: null, inviter_id: userId,
      status: 'pending', role: 'admin', expires_at: expires }),
    source('apikey', legacy('key'), { reference_id: userId, enabled: 'true', key: 'discard', config_id: 'default',
      metadata: null, permissions: null, expires_at: expires, rate_limit_enabled: 'true', rate_limit_max: '120',
      rate_limit_time_window: '60000' }),
    source('session', legacy('ses'), { token: 'discard' }), source('verification', legacy('ver'), { value: 'discard' }),
    source('product_secret', legacy('psec'), { product_id: productId, client_secret: 'discard' }),
  ], document);
  await db.transaction(tx => importIdentities(tx, batch, mapping()));
  expect(await verifiedPerson(db, userId)).toBe(true);
  expect(await db.select().from(schema.workspace)).toMatchObject([{ id: orgId, slug, metadata }]);
  expect(await db.select().from(schema.workspaceMember)).toMatchObject([{ id: legacy('ou'), workspaceId: orgId, userId, role: 'member' }]);
  expect(await db.select().from(schema.account)).toMatchObject([{ id: legacy('acc'), userId, providerId: 'google',
    accountId: 'existing', accessToken: null }]);
  expect(await db.select().from(p.owner)).toMatchObject([{ projectId: productId, participantId, userId }]);
  const projects = await db.select().from(schema.project);
  expect(projects.map(row => [row.environment, row.id]).sort()).toEqual([['live', productId], ['sandbox', sandboxId]]);
  const receipt = (prefix: string) => receipts.find(r => r.sourceId === legacy(prefix));
  expect(receipt('pu')).toMatchObject({ disposition: 'archived', detail: { userId, productId, role: 'admin', workspaceRole: 'member' } });
  expect(receipt('inv')).toMatchObject({ disposition: 'archived', detail: { status: 'pending', requiresAdminReview: true } });
  for (const prefix of ['ses', 'ver', 'key', 'psec']) expect(receipt(prefix)?.disposition).toBe('revoked');
  expect(JSON.stringify(receipts)).not.toContain('discard');
  for (const table of [schema.session, schema.verification, schema.apikey, schema.invitation])
    expect(await db.select({ id: table.id }).from(table)).toEqual([]);
  const secrets = await db.select().from(schema.projectSecrets);
  const touch = { id: 'legacy-touch', projectId: productId, occurredAt: new Date() };
  const verify = (jwt: string, projectId = productId) => db.transaction(tx => verifyHandoff(tx, projectId, jwt));
  const live = await signHandoff(secrets.find(s => s.projectId === productId)!.clientSecret, touch);
  await expect(verify(live)).resolves.toMatchObject({ sub: touch.id, projectId: productId });
  await expect(verify(await signHandoff('discard', touch))).rejects.toMatchObject({ code: 'invalid' });
  await expect(verify(live, sandboxId)).rejects.toMatchObject({ code: 'invalid' });
});
