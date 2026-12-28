import { widgetAudience } from '../project-audience.js';
import type { SourceRecord } from './preflight.js';
import type { VerifiedMapping } from './identities.js';
import type { HistoryMapping } from './history.js';

export function requireIdentity(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unresolved transfer identity');
}

// Normalization happens under the independently admitted TIME_BASIS. Retain
// all PostgreSQL digits; Date is only used to validate the whole second.
export function utcInstant(value: string) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(value);
  requireIdentity(match);
  const millis = Date.parse(`${match[1]}Z`);
  requireIdentity(Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 19) === match[1]);
  return BigInt(millis) * 1000n + BigInt((match[2] ?? '').padEnd(6, '0'));
}

type NormalizeTime = (record: SourceRecord, column: string) => string;

type Base = { id: string; createdAt: string; updatedAt: string };
type Membership = Base & { userId: string; role: string };
type IdentityRow =
  | Base & { table: 'public.user'; name: string; email: string; emailVerified: boolean; image: string | null;
      role: string | null; banned: boolean | null; banReason: string | null; banExpires: string | null }
  | Base & { table: 'public.account'; accountId: string; providerId: string; userId: string }
  | Base & { table: 'public.org'; name: string; slug: string | null; metadata: string | null; logo: string | null }
  | Membership & { table: 'public.org_user'; orgId: string }
  | Membership & { table: 'public.product_user'; productId: string }
  | Membership & { table: 'public.program_user'; programId: string }
  | Base & { table: 'public.product'; orgId: string | null; name: string; slug: string | null; logo: string | null;
      url: string | null; targetAudience?: ReturnType<typeof widgetAudience>;
      onboarding: { appType: string | null; useCase: string | null; paymentProvider: string | null;
        onboardingCompleted: boolean | null; onboardingStep: number | null } }
  | Base & { table: 'public.participant'; productId: string; name: string | null; email: string | null;
      externalId: string | null; firstPurchaseEventId: string | null; ownerUserId: string | null; ownershipVerifiedBy: string | null;
      ownershipEvidence: string | null; ownershipVerifiedAt: string | null; payoutRecipient: unknown }
  | Base & { table: 'public.invitation'; orgId: string | null; productId: string | null; role: string | null;
      status: string; expiresAt: string; inviterId: string }
  | Base & { table: 'public.apikey'; enabled: boolean | null; expiresAt: string | null; referenceId: string;
      configId: string | null; rateLimitEnabled: boolean | null; rateLimitMax: number | null; rateLimitTimeWindow: number | null;
      scope: { orgId: string; productId: string | null; programId: string | null } | null }
  | { table: 'public.product_secret'; id: string; productId: string }
  | { table: 'public.session' | 'public.verification'; id: string };
export type IdentityRows = readonly IdentityRow[];
export const identityTables = [
  'public.user', 'public.account', 'public.org', 'public.org_user', 'public.product', 'public.product_secret',
  'public.product_user', 'public.program_user', 'public.invitation', 'public.apikey', 'public.session',
  'public.verification', 'public.participant',
] as const satisfies readonly IdentityRow['table'][];

function keyScope(metadata: string | null, permissions: string | null) {
  if (metadata === null && permissions === null) return null;
  requireIdentity(metadata && permissions);
  const meta: unknown = JSON.parse(metadata);
  const grants: unknown = JSON.parse(permissions);
  requireIdentity(meta && typeof meta === 'object' && 'organizationId' in meta &&
    grants && typeof grants === 'object' && !Array.isArray(grants));
  const orgId = meta.organizationId;
  requireIdentity(typeof orgId === 'string' && orgId.trim() && Object.hasOwn(grants, orgId));
  const access: unknown = Reflect.get(grants, orgId);
  requireIdentity(Array.isArray(access) && access.length === 1 && access[0] === 'full_access');
  if (!('referralScope' in meta)) {
    requireIdentity(Object.keys(grants).length === 1);
    return { orgId, productId: null, programId: null };
  }
  const scope = meta.referralScope;
  requireIdentity(scope && typeof scope === 'object' && 'productId' in scope && 'programId' in scope);
  const { productId, programId } = scope;
  requireIdentity(typeof productId === 'string' && productId.trim() && typeof programId === 'string' && programId.trim() &&
    Object.keys(grants).length === 2 && 'referrals' in grants && Array.isArray(grants.referrals) &&
    grants.referrals.length === 2 && grants.referrals.includes('resolve') && grants.referrals.includes('purchase'));
  return { orgId, productId, programId };
}

// Allowlist at the private preflight boundary, not after staging credentials.
// A column absent from B is not an SQL NULL in F. Only explicit, known B
// differences are supported; the caller must still pass F lineage to import.
function identityRow(record: SourceRecord, utc: NormalizeTime): IdentityRow {
  const { table, id, values, absent } = record;
  requireIdentity(id.trim() && values.id === id);
  const field = (name: string) => {
    const value = values[name];
    requireIdentity(value === null || typeof value === 'string');
    return value;
  };
  const text = (name: string) => {
    const value = field(name);
    requireIdentity(value !== null && value.trim());
    return value;
  };
  const bool = (name: string) => {
    const value = field(name);
    requireIdentity(value === null || value === 'true' || value === 'false');
    return value === null ? null : value === 'true';
  };
  const int = (name: string) => {
    const value = field(name);
    if (value === null) return null;
    requireIdentity(/^-?\d+$/.test(value) && Number.isSafeInteger(Number(value)));
    return Number(value);
  };
  const time = (name: string) => {
    text(name);
    const value = utc(record, name);
    utcInstant(value);
    return value;
  };
  const optionalTime = (name: string) => field(name) === null ? null : time(name);
  const base = () => ({ id, createdAt: time('created_at'), updatedAt: time('updated_at') });
  const membership = () => ({ ...base(), userId: text('user_id'), role: text('role') });
  switch (table) {
    case 'public.user': {
      const emailVerified = bool('email_verified');
      requireIdentity(emailVerified !== null);
      return { table, ...base(), name: text('name'), email: text('email'), emailVerified, image: field('image'),
        role: field('role'), banned: bool('banned'), banReason: field('ban_reason'), banExpires: optionalTime('ban_expires') } as const;
    }
    case 'public.account': return { table, ...base(), providerId: text('provider_id'), accountId: text('account_id'), userId: text('user_id') } as const;
    case 'public.org': return { table, ...base(), name: text('name'), slug: field('slug'), metadata: field('metadata'), logo: field('logo') } as const;
    case 'public.org_user': return { table, ...membership(), orgId: text('org_id') } as const;
    case 'public.product_user': return { table, ...membership(), productId: text('product_id') } as const;
    case 'public.program_user': return { table, ...membership(), programId: text('program_id') } as const;
    case 'public.product': return { table, ...base(), orgId: field('org_id'), name: text('name'), slug: field('slug'),
      targetAudience: widgetAudience(values.metadata ?? null),
      logo: field('logo'), url: field('url'), onboarding: { appType: field('app_type'), useCase: field('use_case'),
        paymentProvider: field('payment_provider'), onboardingCompleted: bool('onboarding_completed'), onboardingStep: int('onboarding_step') } } as const;
    case 'public.participant': {
      const optional = (name: string) => absent.includes(name) ? null : field(name);
      const recipient = optional('payout_recipient');
      return { table, ...base(), productId: text('product_id'), name: field('name'), email: field('email'), externalId: field('external_id'),
        firstPurchaseEventId: optional('first_purchase_event_id'), ownerUserId: optional('owner_user_id'),
        ownershipVerifiedBy: optional('ownership_verified_by'), ownershipEvidence: optional('ownership_evidence'),
        ownershipVerifiedAt: absent.includes('ownership_verified_at') ? null : optionalTime('ownership_verified_at'),
        payoutRecipient: recipient === null ? null : JSON.parse(recipient) as unknown } as const;
    }
    case 'public.invitation': return { table, ...base(), orgId: field('organization_id'), productId: field('product_id'),
      role: field('role'), status: text('status'), expiresAt: time('expires_at'), inviterId: text('inviter_id') } as const;
    case 'public.apikey': return { table, ...base(), enabled: bool('enabled'), expiresAt: optionalTime('expires_at'),
      referenceId: text(absent.includes('reference_id') ? 'user_id' : 'reference_id'),
      scope: keyScope(field('metadata'), field('permissions')),
      configId: absent.includes('config_id') ? null : text('config_id'), rateLimitEnabled: bool('rate_limit_enabled'),
      rateLimitMax: int('rate_limit_max'), rateLimitTimeWindow: int('rate_limit_time_window') } as const;
    case 'public.product_secret': return { table, id, productId: text('product_id') } as const;
    case 'public.session': case 'public.verification': return { table, id } as const;
    default: throw new Error('Unexpected identity table');
  }
}

export function identityRows(records: readonly SourceRecord[], utc: NormalizeTime): IdentityRows {
  return records.map(record => identityRow(record, utc));
}
type Row<T extends string> = Extract<IdentityRows[number], { table: T }>;

export function accountLinks(rows: IdentityRows) {
  const seen = new Set<string>();
  const links = [];
  for (const row of rows) {
    if (row.table !== 'public.account') continue;
    const { id, createdAt, updatedAt, providerId, userId, accountId } = row;
    const key = `${providerId}\0${accountId}`;
    requireIdentity(!seen.has(key) && (providerId === 'google' || (providerId === 'credential' && accountId === userId)));
    seen.add(key);
    links.push({ id, createdAt, updatedAt, userId, providerId, accountId });
  }
  return links;
}

export function userAccess(row: Row<'public.user'>, users: VerifiedMapping['users']) {
  const admission = users.get(row.id)?.admission;
  const service = row.role === 'service';
  requireIdentity(admission && (admission === 'service') === service);
  // Admission is only the personal-workspace preference. verifiedPerson
  // independently checks verification, service and even elapsed bans.
  return { enabled: admission === 'merchant', service };
}

export function memberAccess(row: Row<'public.org_user'>, users: VerifiedMapping['users'], members: VerifiedMapping['members']) {
  const proof = members.get(row.id);
  requireIdentity(proof && proof.userId === row.userId && proof.orgId === row.orgId && proof.role === row.role);
  const admission = users.get(row.userId)?.admission;
  if (admission === 'service') return null;
  requireIdentity(admission === 'merchant');
  return { workspaceId: row.orgId, userId: row.userId, role: proof.role };
}

type Entry<M> = M extends ReadonlyMap<string, infer V> ? V : never;
export function participantBinding(row: Row<'public.participant'>, proof: Entry<VerifiedMapping['participants']> | undefined,
  project: Entry<VerifiedMapping['projects']>, collidesWithUser: boolean) {
  requireIdentity(proof && proof.id === row.id && proof.productId === row.productId && project.id === row.productId);
  const { ownerUserId: userId, ownershipVerifiedAt: verifiedAt, ownershipVerifiedBy: verifiedBy, ownershipEvidence: evidence } = row;
  if (userId === null) requireIdentity(verifiedBy === null && verifiedAt === null && evidence === null && row.payoutRecipient === null);
  if (proof.origin === 'archive-unused') {
    // The independently approved archive decision certifies the dependency
    // inventory. Any surviving financial FK also prevents publication.
    requireIdentity(row.externalId === null && userId === null && row.firstPurchaseEventId === null && proof.decisionRef.trim());
    return null;
  }
  const { origin, externalId } = proof;
  requireIdentity(externalId.trim() && (row.externalId === null || row.externalId === externalId) && userId === proof.ownerUserId);
  requireIdentity((origin === 'console') === project.console);
  if (origin === 'tenant') requireIdentity(project.customerKind === 'group' && userId === null);
  if (origin === 'console') requireIdentity(project.customerKind === 'individual' && userId !== null);
  if (collidesWithUser && origin !== 'tenant') requireIdentity(userId === externalId);
  let owner = null;
  if (userId !== null) {
    requireIdentity(verifiedBy && verifiedAt && (evidence?.trim() || (evidence === null && userId === verifiedBy && userId === externalId)));
    if (row.payoutRecipient !== null) {
      const recipient = row.payoutRecipient;
      requireIdentity(typeof recipient === 'object' && 'providedBy' in recipient && recipient.providedBy === userId);
    }
    owner = { userId, verifiedBy, verifiedAt, evidence };
  }
  const kind = origin === 'tenant' ? 'group' as const : 'individual' as const;
  return { kind, origin, externalId, owner };
}

// Unlike completed sales, accepted but unpaid orders need not have an F
// participant FK. Mixed checkout cannot create a buyer or change their engine.
export function requireOrderDomains(ids: VerifiedMapping, history: HistoryMapping) {
  if (!history.orders.length) return;
  const claimed = new Set<string>();
  const dedicated = new Set<string>();
  for (const { projectId, buyerId } of history.claims) {
    const project = ids.projects.get(projectId);
    const party = ids.participants.get(buyerId);
    requireIdentity(project && party && party.productId === projectId && party.origin !== 'archive-unused');
    if (project.ingress === 'mixed') claimed.add(buyerId);
    else if ((party.origin === 'tenant') === (project.customerKind === 'group'))
      dedicated.add(`${projectId}\0${party.externalId}`);
  }
  const buyers = new Map<string, { members: Set<string>; hasClaim: boolean }>();
  for (const project of ids.projects.values()) {
    if (project.ingress !== 'mixed') continue;
    for (const domain of project.domains) {
      if (domain.engine !== 'partner') continue;
      const subject = { members: new Set(domain.participantIds), hasClaim: domain.participantIds.some(id => claimed.has(id)) };
      for (const id of subject.members) {
        const party = ids.participants.get(id);
        requireIdentity(party && party.productId === project.id && party.origin !== 'archive-unused');
        if ((party.origin === 'tenant') !== (project.customerKind === 'group')) continue;
        buyers.set(`${project.id}\0${party.externalId}`, subject);
      }
    }
  }
  for (const { projectId, externalId, snapshot } of history.orders) {
    const project = ids.projects.get(projectId);
    requireIdentity(project);
    const referrerId = snapshot.attribution.referrerParticipantId;
    const referrer = ids.participants.get(referrerId);
    // Late checkout still joins the code to its owner, even for buyer-only terms.
    requireIdentity(referrer && referrer.productId === projectId && referrer.origin !== 'archive-unused' &&
      referrer.ownerUserId && referrer.externalId !== externalId);
    const key = `${projectId}\0${externalId}`;
    if (project.ingress === 'partner') {
      // The project's fixed buyer kind also applies to buyers created on payment.
      if (snapshot.firstPaidOnly) {
        requireIdentity(!dedicated.has(key));
        dedicated.add(key);
      }
      continue;
    }
    const buyer = buyers.get(key);
    requireIdentity(buyer && !buyer.members.has(referrerId));
    if (snapshot.firstPaidOnly) {
      requireIdentity(!buyer.hasClaim);
      buyer.hasClaim = true;
    }
  }
}

export function keyLifetime(row: Pick<Row<'public.apikey'>, 'enabled' | 'expiresAt'>, cutoverAt: string) {
  requireIdentity(typeof row.enabled === 'boolean');
  if (!row.enabled) return { state: 'revoked', remainingSeconds: 0 } as const;
  if (row.expiresAt === null) return { state: 'never', remainingSeconds: null } as const;
  const micros = utcInstant(row.expiresAt) - utcInstant(cutoverAt);
  if (micros <= 0n) return { state: 'expired', remainingSeconds: 0 } as const;
  const remainingSeconds = Number(micros / 1_000_000n);
  return { state: remainingSeconds < 86400 ? 'rotate-before-cutover' : 'active', remainingSeconds } as const;
}
