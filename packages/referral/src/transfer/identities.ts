import { createHash, randomBytes } from 'node:crypto';
import { consoleContracts } from '@refref/api-contracts/apps/v1';
import { partnerSchema as p, schema, settlementSchema as s } from '@refref/coredb';
import { maxApiKeyDays, referralIdentifierSchema as id, referralSlugSchema, workspaceRoles } from '@refref/types';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { insertProject } from '../programs.js';
import type { Transaction } from '../service.js';
import type { Inventory } from './preflight.js';
import type { HistoryMapping } from './history.js';
import {
  accountLinks, keyLifetime, memberAccess, participantBinding, requireIdentity, requireOrderDomains, userAccess, utcInstant,
  type IdentityRows,
} from './identity-mapping.js';
export { identityRows, identityTables, type IdentityRows } from './identity-mapping.js';

const role = z.enum(workspaceRoles);
const member = { id, userId: id, role };
const assignment = { ...member, productId: id, workspaceRole: role.nullable() };
const approved = z.strictObject({
  sourceCatalog: z.string().regex(/^[a-f0-9]{64}$/), checkpoint: z.string().regex(/^\d+:\d+:(?:\d+(?:,\d+)*)?$/),
  timeBasis: id, archiveRef: id, cutoverAt: id,
  users: z.array(z.strictObject({ id, admission: z.enum(['merchant', 'portal', 'service']) })),
  members: z.array(z.strictObject({ ...member, orgId: id })),
  projects: z.array(z.strictObject({
    id, orgId: id, liveSlug: referralSlugSchema, sandboxId: id, sandboxSlug: referralSlugSchema,
    customerKind: z.enum(['individual', 'group']), console: z.boolean(), ingress: z.enum(['partner', 'mixed']),
    mixedEvidence: id.nullable(), domains: z.array(z.strictObject({
      id, engine: z.enum(['native', 'partner']), evidence: id, participantIds: z.array(id).min(1),
    })),
  })),
  productUsers: z.array(z.strictObject(assignment)),
  programUsers: z.array(z.strictObject({ ...assignment, programId: id })),
  participants: z.array(z.discriminatedUnion('origin', [
    z.strictObject({ id, productId: id, origin: z.literal('archive-unused'), decisionRef: id }),
    z.strictObject({ id, productId: id, externalId: id, origin: z.enum(['classic', 'tenant', 'console']), ownerUserId: id.nullable() }),
  ])),
  keys: z.array(z.strictObject({ id, referenceId: id, orgId: id, productId: id.nullable(), programId: id.nullable(),
    enabled: z.boolean(), expiresAt: id.nullable(), action: z.enum(['retire', 'reissue', 'rotated-before-cutover']),
    rotationRef: id.nullable() })),
});

type Document = z.output<typeof approved>;
export type VerifiedMapping = {
  readonly [K in keyof Document]: Document[K] extends Array<infer Item> ? ReadonlyMap<string, Item> : Document[K];
};
function index<T extends { id: string }>(rows: T[]) {
  const result = new Map<string, T>();
  for (const row of rows) {
    requireIdentity(!result.has(row.id));
    result.set(row.id, row);
  }
  return result;
}

// The caller obtains the digest from the separate owner admission, never
// from the document or a runtime DTO. As in preflight, require canonical
// bytes too: JSON.parse otherwise silently chooses the last duplicate key.
export function parseVerifiedMapping(bytes: Buffer, approvedSha256: string): VerifiedMapping {
  requireIdentity(createHash('sha256').update(bytes).digest('hex') === approvedSha256);
  const raw: unknown = JSON.parse(bytes.toString('utf8'));
  requireIdentity(Buffer.from(JSON.stringify(raw)).equals(bytes));
  const parsed = approved.safeParse(raw);
  requireIdentity(parsed.success);
  const { users, members, projects, productUsers, programUsers, participants, keys, ...snapshot } = parsed.data;
  utcInstant(snapshot.cutoverAt);
  const ids = new Set<string>(), slugs = new Set<string>();
  for (const project of projects) {
    ids.add(project.id).add(project.sandboxId);
    slugs.add(project.liveSlug).add(project.sandboxSlug);
    requireIdentity(!project.console || (project.customerKind === 'individual' && project.ingress === 'partner'));
    requireIdentity(project.ingress === 'partner' ? project.mixedEvidence === null && !project.domains.length :
      project.mixedEvidence && new Set(project.domains.map(d => d.engine)).size === 2);
    const scoped = new Set<string>();
    for (const domain of index(project.domains).values()) for (const participantId of domain.participantIds) {
      requireIdentity(!scoped.has(participantId));
      scoped.add(participantId);
    }
  }
  requireIdentity(ids.size === projects.length * 2 && slugs.size === projects.length * 2);
  const memberships = new Set<string>();
  for (const member of members) {
    const pair = `${member.orgId}\0${member.userId}`;
    requireIdentity(!memberships.has(pair));
    memberships.add(pair);
  }
  for (const key of keys) {
    if (key.expiresAt !== null) utcInstant(key.expiresAt);
    if (key.action !== 'retire') requireIdentity(memberships.has(`${key.orgId}\0${key.referenceId}`));
    requireIdentity((key.productId === null) === (key.programId === null) &&
      (key.action === 'rotated-before-cutover') === (key.rotationRef !== null));
  }
  return { ...snapshot, users: index(users), members: index(members), projects: index(projects),
    productUsers: index(productUsers), programUsers: index(programUsers), participants: index(participants), keys: index(keys) };
}

export type IdentityBatch = {
  inventory: Inventory;
  rows: IdentityRows;
  record(tx: Transaction, entry: {
    sourceTable: string; sourceId: string; disposition: 'imported' | 'archived' | 'revoked'; detail: Record<string, unknown>;
  }): Promise<void>;
};
export type Counts = Record<string, number>;
function matchInventory(inventory: Inventory, map: VerifiedMapping) {
  requireIdentity(inventory.stage === 'F' && inventory.blockers.length === 0 && inventory.timeBasis === map.timeBasis &&
    inventory.source.schema === map.sourceCatalog && inventory.source.checkpoint === map.checkpoint);
  for (const [table, entries] of [
    ['user', map.users], ['org_user', map.members], ['product', map.projects], ['product_user', map.productUsers],
    ['program_user', map.programUsers], ['participant', map.participants], ['apikey', map.keys],
  ] as const) requireIdentity(inventory.source.counts[`public.${table}`] === String(entries.size));
}

// Native BA and Project timestamps are UTC without timezone; the participant
// and partner tables use timestamptz. Never round either through a JS Date.
const instant = (value: string) => sql`${value}::timestamptz`;
const dates = (row: { createdAt: string; updatedAt: string }) => ({
  createdAt: sql`${instant(row.createdAt)} AT TIME ZONE 'UTC'`, updatedAt: sql`${instant(row.updatedAt)} AT TIME ZONE 'UTC'`,
});
const recipient = z.strictObject({ name: z.string().min(1).max(200), details: z.string().min(1).max(1000), providedBy: id, providedAt: id });

/** Import bounded PK pages in identityTables order, after the complete
 * inspection. The owner-only receipt must commit or roll back with this tx.
 * archiveRef addresses the recoverable source by table/PK, including original
 * metadata, invitation addresses and unused history, not a second login path. */
export async function importIdentities(tx: Transaction, batch: IdentityBatch, map: VerifiedMapping): Promise<Counts> {
  const { inventory, rows, record } = batch;
  matchInventory(inventory, map);
  const counts: Counts = {};
  const emails = new Set<string>();
  for (const row of rows) if (row.table === 'public.user') {
    const email = row.email.trim().toLowerCase();
    requireIdentity(!emails.has(email) && row.email === row.email.trim());
    emails.add(email);
  }
  // SQL's unique index is case-sensitive. A prior page may contain a
  // differently cased address which Better Auth would resolve ambiguously.
  if (emails.size) {
    const collision = await tx.select({ id: schema.user.id }).from(schema.user)
      .where(inArray(sql`lower(${schema.user.email})`, [...emails])).limit(1);
    requireIdentity(!collision.length);
  }
  const links = accountLinks(rows);
  let account = 0;
  for (const row of rows) {
    const { id: sourceId, table: sourceTable } = row;
    let disposition: 'imported' | 'archived' | 'revoked' = 'imported';
    let detail: Record<string, unknown>;
    switch (row.table) {
      case 'public.user': {
        const { enabled, service } = userAccess(row, map.users);
        await tx.insert(schema.user).values({ id: sourceId, ...dates(row), name: row.name, email: row.email,
          emailVerified: row.emailVerified, image: row.image });
        await tx.insert(p.accountState).values({ userId: sourceId, service, banned: row.banned, banReason: row.banReason,
          banExpires: row.banExpires === null ? null : instant(row.banExpires) });
        await tx.insert(p.consoleAdmission).values({ userId: sourceId, enabled });
        detail = { enabled, service };
        break;
      }
      case 'public.account': {
        const link = links[account++]!;
        await tx.insert(schema.account).values({ ...link, ...dates(link) });
        detail = { userId: link.userId, action: link.providerId === 'credential' ? 'reset' : 'new-consent' };
        break;
      }
      case 'public.org': {
        if (row.slug !== null) requireIdentity(row.slug.trim() && !/[\s/?#]/.test(row.slug));
        await tx.insert(schema.workspace).values({ id: sourceId, ...dates(row), name: row.name, logo: row.logo, metadata: row.metadata, slug: row.slug });
        detail = { workspaceId: sourceId };
        break;
      }
      case 'public.org_user': {
        const grant = memberAccess(row, map.users, map.members);
        if (grant) await tx.insert(schema.workspaceMember).values({ id: sourceId, ...dates(row), ...grant });
        else disposition = 'archived';
        detail = { workspaceId: row.orgId, userId: row.userId, role: row.role };
        break;
      }
      case 'public.product': {
        const project = map.projects.get(sourceId);
        requireIdentity(project && project.orgId === row.orgId);
        const fields = consoleContracts['project.create'].request.safeParse({ name: row.name, url: row.url, logo: row.logo });
        requireIdentity(fields.success && fields.data.name === row.name);
        const pair = await insertProject(tx, fields.data, {
          author: 'system:transfer', workspaceId: project.orgId,
          live: { projectId: sourceId, slug: project.liveSlug, clientSecret: randomBytes(32).toString('hex') },
          sandbox: { projectId: project.sandboxId, slug: project.sandboxSlug, clientSecret: randomBytes(32).toString('hex') },
        });
        requireIdentity(pair.clientId !== pair.sandbox.clientId && pair.clientSecret !== pair.sandbox.clientSecret);
        await tx.update(schema.project).set({ ...dates(row),
          metadata: JSON.stringify({ refref: row.onboarding, targetAudience: row.targetAudience }) })
          .where(eq(schema.project.id, sourceId));
        // Mixed must first bind both disjoint populations. Until then the
        // narrower ingress forbids all native sales on the imported Project.
        await tx.insert(p.projectPolicy).values({ projectId: sourceId, ingress: 'partner', customerKind: project.customerKind });
        detail = { workspaceId: project.orgId, projectId: sourceId, sandboxId: pair.sandbox.id, productSlug: row.slug };
        break;
      }
      case 'public.product_user': case 'public.program_user': {
        const proof = row.table === 'public.product_user' ? map.productUsers.get(sourceId) : map.programUsers.get(sourceId);
        requireIdentity(proof && proof.userId === row.userId && proof.role === row.role && (row.table === 'public.product_user'
          ? proof.productId === row.productId : 'programId' in proof && proof.programId === row.programId));
        const project = map.projects.get(proof.productId);
        requireIdentity(project);
        const m = schema.workspaceMember;
        const [grant] = await tx.select({ role: m.role }).from(m).where(and(eq(m.workspaceId, project.orgId), eq(m.userId, row.userId)));
        requireIdentity((grant?.role ?? null) === proof.workspaceRole);
        disposition = 'archived';
        detail = { ...proof, workspaceId: project.orgId };
        break;
      }
      case 'public.participant': {
        const projectId = row.productId, participantId = sourceId;
        const project = map.projects.get(projectId), proof = map.participants.get(sourceId);
        requireIdentity(project);
        const externalId = proof && proof.origin !== 'archive-unused' ? proof.externalId : null;
        const binding = participantBinding(row, proof, project, externalId !== null && map.users.has(externalId));
        if (!binding) {
          disposition = 'archived';
          detail = { projectId, reason: 'approved-unused' };
          break;
        }
        const { owner, origin, kind } = binding;
        const subject = { projectId, kind, externalId: binding.externalId };
        await tx.insert(schema.participant).values({ ...subject, id: participantId, name: row.name, email: row.email,
          createdAt: instant(row.createdAt), updatedAt: instant(row.updatedAt), provenance: { principal: 'system:transfer', operation: 'import' } });
        if (owner) {
          const access = map.users.get(owner.userId)?.admission;
          requireIdentity(access && access !== 'service' && (origin !== 'console' || access === 'merchant'));
          await tx.insert(p.owner).values({ projectId, participantId, ...owner, verifiedAt: instant(owner.verifiedAt) });
        }
        requireIdentity(origin !== 'console' || owner);
        await tx.insert(p.identity).values({ ...subject, participantId, origin, createdAt: instant(row.createdAt),
          userId: origin === 'console' && owner ? owner.userId : null });
        if (row.payoutRecipient !== null) {
          const parsed = recipient.safeParse(row.payoutRecipient);
          requireIdentity(parsed.success && parsed.data.name.trim() && parsed.data.details.trim());
          requireIdentity(owner && utcInstant(parsed.data.providedAt) >= utcInstant(owner.verifiedAt));
          await tx.insert(s.payoutRecipient).values({ projectId, participantId, recipient: parsed.data });
        }
        // History imports claims only after the actual matching payment.
        detail = { projectId, kind, origin, firstPurchaseEventId: row.firstPurchaseEventId };
        break;
      }
      case 'public.invitation': {
        disposition = 'archived';
        detail = { orgId: row.orgId, productId: row.productId, status: row.status, role: row.role, inviterId: row.inviterId,
          expiresAt: row.expiresAt, requiresAdminReview: row.status === 'pending' && utcInstant(row.expiresAt) > utcInstant(map.cutoverAt) };
        break;
      }
      case 'public.apikey': {
        const key = map.keys.get(sourceId);
        requireIdentity(key && key.referenceId === row.referenceId && key.expiresAt === row.expiresAt && key.enabled === row.enabled);
        if (row.scope) requireIdentity(row.scope.orgId === key.orgId && row.scope.productId === key.productId && row.scope.programId === key.programId);
        const lifetime = keyLifetime(row, map.cutoverAt);
        if (key.action !== 'retire') {
          requireIdentity(row.scope && map.users.get(key.referenceId)?.admission === 'service' &&
            (key.productId === null || map.projects.get(key.productId)?.orgId === key.orgId));
          requireIdentity(key.action === 'rotated-before-cutover' ? lifetime.state === 'rotate-before-cutover' :
            lifetime.state === 'never' || (lifetime.state === 'active' && lifetime.remainingSeconds <= maxApiKeyDays * 86400));
        }
        disposition = 'revoked';
        detail = { ...key, ...lifetime, configId: row.configId, rateLimitEnabled: row.rateLimitEnabled,
          rateLimitMax: row.rateLimitMax, rateLimitTimeWindow: row.rateLimitTimeWindow };
        break;
      }
      case 'public.product_secret': case 'public.session': case 'public.verification': {
        disposition = 'revoked';
        detail = row.table === 'public.product_secret' ? { projectId: row.productId } : {};
        break;
      }
    }
    await record(tx, { sourceId, sourceTable, disposition, detail: { ...detail, archiveRef: map.archiveRef } });
    counts[sourceTable] = (counts[sourceTable] ?? 0) + 1;
  }
  return counts;
}

/** Run once after participant, referral and purchase history. The DB
 * activation trigger independently checks the two populations and locks
 * the financial tables. Never create an account to satisfy that trigger. */
export async function finalizeIdentityPolicies(tx: Transaction, inventory: Inventory, map: VerifiedMapping, history: HistoryMapping) {
  matchInventory(inventory, map);
  requireOrderDomains(map, history);
  for (const project of map.projects.values()) {
    if (project.ingress !== 'mixed') continue;
    const projectId = project.id;
    for (const { id, engine, evidence, participantIds } of project.domains) {
      await tx.insert(p.purchaseDomain).values({ projectId, id, engine, evidence });
      for (let i = 0; i < participantIds.length; i += 256) {
        await tx.insert(p.purchaseScope).values(participantIds.slice(i, i + 256).map(participantId => ({ projectId, participantId, domainId: id })));
      }
    }
    const activated = await tx.update(p.projectPolicy).set({ ingress: 'mixed', mixedEvidence: project.mixedEvidence })
      .where(and(eq(p.projectPolicy.projectId, projectId), eq(p.projectPolicy.ingress, 'partner'))).returning({ id: p.projectPolicy.projectId });
    requireIdentity(activated.length === 1);
  }
}
