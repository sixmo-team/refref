import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { frozenCommissionSchema, minorPurchaseRequestSchema, purchaseEventMetadataV2Schema, referralSnapshotV1Schema } from '@refref/api-contracts/v1';
import { partnerSchema as p, settlementSchema } from '@refref/coredb';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { apiSource, type Transaction } from '../service.js';
import { partnerRewardConfig } from '@refref/api-contracts/apps/v1';
import { utcNotAfter } from '@refref/types';
import { approvedEconomics, buyerDiscount, withinWindow } from '../partner/program-policy.js';
import { currentTermsId } from '../partner/membership.js';
import { retainedCredit } from '../partner/commission.js';
import { historicalKey, verifiedLandingPage } from '../partner/landing.js';
import { utcInstant } from './identity-mapping.js';
import type { Counts, IdentityBatch } from './identities.js';
import { historyRows, historicalEdition, eventLineage, historicalRule, requireHistory as check } from './history-mapping.js';
export { historyRows, historyTables } from './history-mapping.js';

const id = z.string().refine(value => !!value.trim());
const version = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const mode = z.enum(['classic', 'frozen']);
const project = { projectId: id };
const scope = { ...project, programId: id };
const period = { startDate: id.nullable(), endDate: id.nullable() };
const object = z.record(z.string(), z.json());
const review = z.strictObject({ ...period, version, approvedBy: id, approvedAt: id, digest,
  economics: object, rewardConfig: object, effectiveRules: z.array(object), confirmation: object });
const payment = minorPurchaseRequestSchema.shape.payload.shape;
const document = z.strictObject({
  sourceCatalog: digest, checkpoint: id, timeBasis: id, archiveRef: id, cutoverAt: id,
  programs: z.array(z.strictObject({ id, ...project, templateId: id, version, revision: version, mode, reviews: z.array(review) })),
  rules: z.array(z.strictObject({ id, ...scope, origin: z.enum(['template', 'custom', 'unresolved']),
    type: id, priority: z.int().nullable(), isActive: z.boolean().nullable(), effectiveConfig: object })),
  terms: z.array(z.strictObject({ id, ...scope, version, mode, fingerprint: id })),
  links: z.array(z.strictObject({ id, ...project, codeId: id, productSlug: id, destination: id })),
  custom: z.array(z.strictObject({ id, projectIds: z.array(id) })),
  claims: z.array(z.strictObject({ ...project, buyerId: id, eventId: id })),
  orders: z.array(z.strictObject({ ...scope, version, orderId: payment.orderId, externalId: payment.userId,
    snapshot: referralSnapshotV1Schema, closedAt: id, evidence: id })),
  acknowledgements: z.array(z.strictObject({ id, ...scope, orderId: id, buyerId: id, version, inputTimestamp: z.iso.datetime(), evidence: id })),
  classicProcessing: z.array(z.strictObject({ id, ...project, programId: id.nullable(), evidence: id, outcome: z.literal('processed'),
    transport: z.enum(['web', 'api']), profile: z.enum(['direct', 'partner']),
    purchase: z.strictObject({ definitionId: id, buyerId: id.nullable(), referralId: id.nullable(), codeId: id.nullable(), metadata: object }).optional(),
    credits: z.array(z.strictObject({ id, ruleId: id, participantId: id, type: z.enum(['discount', 'cash']),
      initial: z.strictObject({ amountMinor: z.string().regex(/^(0|-?[1-9]\d{0,9})$/).nullable(), currency: id.nullable(),
        status: z.enum(['pending_disbursal', 'approved', 'rejected', 'disbursed']), metadata: z.json(), disbursedAt: id.nullable() }).optional() })),
  })).default([]),
});
type Document = z.output<typeof document>;
export type ClassicCredit = Document['classicProcessing'][number]['credits'][number];
type Indexed = 'programs' | 'rules' | 'terms' | 'links' | 'custom' | 'acknowledgements' | 'classicProcessing';
export type HistoryMapping = Omit<Document, Indexed> & { [K in Indexed]: ReadonlyMap<string, Document[K][number]> };
function index<T extends { id: string }>(items: T[]) {
  const map = new Map<string, T>();
  for (const item of items) {
    check(!map.has(item.id));
    map.set(item.id, item);
  }
  return map;
}

// Only the independently admitted supplement can supply provenance absent
// from F (in particular, a version, a wire timestamp or an unpaid order).
export function parseHistoryMapping(bytes: Buffer, approvedSha256: string): HistoryMapping {
  check(createHash('sha256').update(bytes).digest('hex') === approvedSha256);
  const raw: unknown = JSON.parse(bytes.toString('utf8'));
  check(Buffer.from(JSON.stringify(raw)).equals(bytes));
  const parsed = document.safeParse(raw);
  check(parsed.success);
  const { programs, rules, terms, links, custom, acknowledgements, classicProcessing, ...rest } = parsed.data;
  const cutoff = utcInstant(rest.cutoverAt);
  const byRule = index(rules);
  for (const order of rest.orders) {
    check(utcInstant(order.closedAt) <= cutoff && utcNotAfter(order.snapshot.acceptedAt, order.closedAt));
    // Late payment posts the accepted rates but still needs the original FK.
    for (const { ruleId } of order.snapshot.commission.rules) {
      const rule = byRule.get(ruleId);
      check(rule && rule.projectId === order.projectId && rule.programId === order.programId);
    }
  }
  const slots = new Set<string>();
  for (const rule of rules) if (rule.origin === 'template' && rule.isActive === true) {
    const slot = JSON.stringify([rule.programId, rule.type]);
    check(!slots.has(slot));
    slots.add(slot);
  }
  for (const program of programs) for (const item of program.reviews)
    check(item.version <= program.version && utcInstant(item.approvedAt) <= cutoff);
  const classic = index(classicProcessing);
  const credits = new Set<string>();
  for (const proof of classic.values()) {
    check((proof.transport === 'api' || proof.profile === 'partner') &&
      (proof.credits.length ? proof.programId !== null && proof.credits.some(c => c.type === 'discount' || c.initial) : !!proof.purchase) &&
      new Set(proof.credits.map(c => c.ruleId)).size === proof.credits.length);
    for (const credit of proof.credits) {
      check(!credits.has(credit.id) && (!proof.purchase || credit.initial));
      credits.add(credit.id);
    }
  }
  for (const claim of rest.claims) check(!classic.has(claim.eventId));
  for (const ack of acknowledgements) check(!classic.has(ack.id));
  return { ...rest, programs: index(programs), rules: byRule, terms: index(terms), links: index(links),
    custom: index(custom), acknowledgements: index(acknowledgements), classicProcessing: classic };
}

export type HistoryBatch = Pick<IdentityBatch, 'record' | 'inventory'> & {
  rows: ReturnType<typeof historyRows>;
  mapping: HistoryMapping;
  firstClaim(projectId: string, buyerId: string): Promise<string | null>;
};
function instant(value: string) {
  utcInstant(value);
  return sql`${value}::timestamptz`;
}
const nullable = (value: string | null) => value === null ? null : instant(value);
const dates = (row: { startDate: string | null; endDate: string | null }) => ({ startDate: nullable(row.startDate), endDate: nullable(row.endDate) });
const tracking = z.strictObject({ calculationVersion: z.literal(1), approvedBy: id, approvedAt: id, ownershipVerified: z.literal(true), termsFingerprint: digest });
const enrollment = z.strictObject({ enabled: z.boolean(), termsId: id.optional() });

// A signed supplement cannot change the buyer side of a published F
// edition. Reconstruct it with the same exact conversion as live checkout.
export function checkReviews(program: Document['programs'][number]) {
  const versions = new Set<number>();
  for (const item of program.reviews) {
    const reward = partnerRewardConfig.safeParse(item.rewardConfig);
    const parsed = frozenCommissionSchema.safeParse(item.economics.commission);
    check(reward.success && parsed.success && !versions.has(item.version));
    versions.add(item.version);
    const { referee, referrer, firstPaidOnly = false } = reward.data;
    const currency = referrer?.currency ?? referee?.currency;
    const commission = parsed.data;
    check(currency && (!referee || referee.currency === currency) && commission.basis === (referrer?.basis ?? null) &&
      commission.rules.every(({ config }) => config.reward.currency === currency &&
        (config.conditions?.firstPaidOnly ?? false) === firstPaidOnly) &&
      isDeepStrictEqual(item.economics, { calculationVersion: 1, currency, firstPaidOnly, commission,
        buyerDiscount: buyerDiscount(referee), validityDays: referee?.validityDays ?? null }));
  }
}

// F referralTermsFingerprint v1 sorts object keys recursively. Its separate
// publication fingerprint depends on original key order, not jsonb order;
// preserve that signed value rather than hashing a modern UI projection.
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, ordered(v)]));
}

// Resolve the page against the already imported definitions and scoped
// referrals. A missing referral must not look like a referral without a code.
type EventLink = { id: string; type: string; codeId: string | null };
async function eventLinks(tx: Transaction, rows: HistoryBatch['rows']) {
  const keys = [];
  for (const row of rows) if (row.table === 'public.event')
    keys.push({ id: row.id, project: row.projectId, definition: row.definitionId, referral: row.referralId });
  return index(await tx.execute<EventLink>(sql`
    SELECT e.id, d.type, r.code_id AS "codeId"
    FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS e(id text, project text, definition text, referral text)
    JOIN partner.event_definition d ON d.id=e.definition
    LEFT JOIN partner.referral r ON r.project_id=e.project AND r.id=e.referral
    WHERE e.referral IS NULL OR r.id IS NOT NULL`));
}

export async function importHistory(tx: Transaction, batch: HistoryBatch): Promise<Counts> {
  const { inventory, rows, mapping: map } = batch;
  check(inventory.stage === 'F' && !inventory.blockers.length && inventory.timeBasis === map.timeBasis &&
    inventory.source.schema === map.sourceCatalog && inventory.source.checkpoint === map.checkpoint);
  for (const [table, entries] of [['program', map.programs], ['reward_rule', map.rules], ['program_terms', map.terms], ['reflink', map.links]] as const)
    check(inventory.source.counts[`public.${table}`] === String(entries.size));
  const counts: Counts = {};
  // Load on first use: a dependency can be inserted earlier in this batch.
  let programs: Map<string, Pick<typeof p.program.$inferSelect, 'id' | 'templateId' | 'status'>> | undefined;
  let links: Map<string, EventLink> | undefined;
  const namespaces = new Map<string, string>();
  for (const row of rows) {
    const { id, table } = row;
    const base = { id, createdAt: instant(row.createdAt), updatedAt: instant(row.updatedAt) };
    const detail: Record<string, unknown> = { archiveRef: map.archiveRef, targetId: id };
    if ('projectId' in row) detail.projectId = row.projectId;
    switch (row.table) {
      case 'public.program': {
        const proof = map.programs.get(id);
        check(proof && proof.projectId === row.projectId && proof.templateId === row.templateId);
        checkReviews(proof);
        const current = proof.reviews.find(r => r.version === proof.version);
        const server = row.config?.serverTracking === undefined ? null : tracking.parse(row.config.serverTracking);
        const self = row.config?.selfService === undefined ? null : enrollment.parse(row.config.selfService);
        check(!!server === !!current && (!self?.enabled || server && self.termsId));
        if (server && current) {
          check(proof.mode === 'frozen' && server.approvedBy === current.approvedBy && utcInstant(server.approvedAt) === utcInstant(current.approvedAt) &&
            current.startDate === row.startDate && current.endDate === row.endDate && isDeepStrictEqual(row.config?.rewardConfig, current.rewardConfig) &&
            createHash('sha256').update(JSON.stringify(ordered(current.rewardConfig))).digest('hex') === server.termsFingerprint);
        }
        check(row.status !== 'active' || proof.mode === 'classic' || current);
        await tx.insert(p.program).values({ ...base, ...dates(row), projectId: row.projectId, name: row.name, templateId: row.templateId,
          config: sql`${row.rawConfig}::jsonb`, status: row.status, version: proof.version, revision: proof.revision,
          mode: proof.mode, selfService: self?.enabled ?? false,
          serverTracking: !!server, approvedBy: server?.approvedBy, approvedAt: server ? instant(server.approvedAt) : null, approvedEconomics: current?.economics });
        for (const review of proof.reviews) await tx.insert(p.programReview).values({ ...review, ...dates(review),
          projectId: row.projectId, programId: id, approvedAt: instant(review.approvedAt) });
        programs?.set(id, { id, templateId: row.templateId, status: row.status });
        detail.version = proof.version;
        break;
      }
      case 'public.reward_rule': {
        const rule = map.rules.get(id), program = map.programs.get(row.programId);
        check(rule && program && rule.programId === row.programId && rule.projectId === program.projectId);
        if (!programs) {
          const ids = new Set<string>();
          for (const item of rows) if (item.table === 'public.reward_rule') ids.add(item.programId);
          const { id, templateId, status } = p.program;
          programs = index(await tx.select({ id, templateId, status }).from(p.program).where(inArray(id, [...ids])));
        }
        const source = programs.get(row.programId);
        check(source && !(source.status === 'active' && rule.origin === 'unresolved'));
        const config = historicalRule(source.templateId, rule.origin, row.type, row.config);
        // Verify every side, including Single's hidden discount and custom
        // rules sharing a template type. A slot label alone is not evidence.
        check(rule.type === row.type && rule.priority === row.priority && rule.isActive === row.isActive &&
          isDeepStrictEqual(rule.effectiveConfig, config));
        await tx.insert(p.rule).values({ ...base, projectId: rule.projectId, programId: row.programId, origin: rule.origin,
          name: row.name, description: row.description, type: row.type, isActive: row.isActive,
          priority: row.priority, config: config === row.config ? sql`${row.rawConfig}::jsonb` : sql`jsonb_set(${row.rawConfig}::jsonb,'{reward,unit}','"fixed"')` });
        detail.origin = rule.origin;
        detail.projectId = rule.projectId;
        break;
      }
      case 'public.program_terms': {
        const terms = map.terms.get(id), program = map.programs.get(row.programId);
        check(terms && program && terms.projectId === row.projectId && terms.programId === row.programId && terms.version <= program.version && terms.fingerprint === row.fingerprint);
        const commission = frozenCommissionSchema.safeParse(JSON.parse(row.commission));
        check(commission.success);
        const review = program.reviews.find(r => r.version === terms.version);
        const projected = historicalEdition(row, commission.data, review);
        await tx.insert(p.terms).values({ ...base, ...terms, ...dates(row), body: row.body, publishedBy: row.publishedBy,
          ...projected, sourceEdition: sql`jsonb_build_object('fingerprint',${row.fingerprint}::text,
            'rewardConfig',${row.rewardConfig}::jsonb,'commission',${row.commission}::jsonb)` });
        detail.fingerprint = terms.fingerprint;
        break;
      }
      case 'public.program_acceptance': {
        const [publication] = await tx.select({ id: p.terms.id }).from(p.terms).where(and(eq(p.terms.id, row.termsId), sql`${p.terms.createdAt} <= ${base.createdAt}`));
        check(publication);
        await tx.insert(p.acceptance).values({ ...row, ...base });
        break;
      }
      case 'public.refcode':
        // reserve_code owns the cross-engine key; never overwrite an old key.
        await tx.insert(p.code).values({ ...row, ...base });
        break;
      case 'public.reflink': {
        const link = map.links.get(id);
        check(link && link.codeId === row.codeId && link.projectId === row.projectId &&
          historicalKey(row.slug, true) === row.slug.toLowerCase() && historicalKey(link.productSlug, true) === link.productSlug.toLowerCase());
        await tx.insert(p.link).values({ ...base, ...link, slug: row.slug });
        break;
      }
      case 'public.referral':
        await tx.insert(p.referral).values({ ...row, ...base });
        links = undefined;
        break;
      case 'public.event_definition': {
        await tx.insert(p.eventDefinition).values({ ...base, name: row.name, description: row.description, type: row.type, config: sql`${row.config}::jsonb` });
        links = undefined;
        const custom = map.custom.get(id);
        if (custom) {
          check(!['signup', 'purchase'].includes(row.type) && new Set(custom.projectIds).size === custom.projectIds.length);
          for (const projectId of custom.projectIds) {
            const changed = await tx.update(p.projectPolicy).set({ customDefinitionIds: sql`array_append(${p.projectPolicy.customDefinitionIds}, ${id})` })
              .where(eq(p.projectPolicy.projectId, projectId)).returning({ id: p.projectPolicy.projectId });
            check(changed.length === 1);
          }
        }
        break;
      }
      case 'public.event': {
        const { projectId, programId, participantId: buyerId, referralId, definitionId } = row;
        links ??= await eventLinks(tx, rows);
        const link = links.get(id);
        check(link);
        const claim = buyerId === null ? null : await batch.firstClaim(projectId, buyerId);
        const { mode, businessKey, payment, ...origin } = eventLineage(row, link.type, claim);
        const ack = map.acknowledgements.get(id), classic = map.classicProcessing.get(id);
        let ruleSnapshot: unknown = null;
        if (classic) {
          check(mode === 'classic' && classic.projectId === projectId && classic.programId === programId);
          // Ledger evidence, not an executable V1 snapshot. F did not store
          // the historical rule revision; don't borrow today's configuration.
          const { purchase, transport, profile } = classic;
          check(!!payment === !!purchase);
          if (purchase) {
            check(isDeepStrictEqual(purchase, { definitionId, buyerId, referralId, codeId: link.codeId, metadata: row.metadata }) &&
              purchase.metadata.schemaVersion === 1 && purchase.metadata.orderId === businessKey);
            if (transport === 'api') {
              const data = purchase.metadata.customData;
              check(purchase.metadata.source === 'api' && typeof purchase.metadata.orderAmount === 'number' &&
                purchase.metadata.orderAmount > 0 && data && typeof data === 'object' &&
                'userId' in data && typeof data.userId === 'string' && data.userId.trim() &&
                'currency' in data && typeof data.currency === 'string' && data.currency.trim());
              // F could acknowledge a purchase before signup. Never infer
              // its buyer or referral from the state at cutover.
              if (buyerId === null) check(referralId === null && !classic.credits.length);
              else check(await tx.$count(p.identity, and(eq(p.identity.projectId, projectId), eq(p.identity.participantId, buyerId),
                eq(p.identity.externalId, data.userId))) === 1);
            }
          }
          ruleSnapshot = { revision: null, rules: classic.credits,
            ...(purchase && { purchase: { ...purchase, eventId: id, projectId, programId, transport, profile } }) };
          detail.classicProcessing = classic.evidence;
        }
        if (mode === 'frozen') {
          const parsed = purchaseEventMetadataV2Schema.safeParse(row.metadata);
          check(parsed.success && row.occurredAt && utcNotAfter(parsed.data.referralSnapshot.acceptedAt, ack?.inputTimestamp ?? row.occurredAt));
          const rules = parsed.data.referralSnapshot.commission.rules;
          for (const rule of rules) check(map.rules.get(rule.ruleId)?.programId === programId);
          if (ack) {
            const program = map.programs.get(ack.programId);
            check(program && ack.projectId === projectId && ack.programId === programId && ack.buyerId === buyerId && ack.orderId === businessKey &&
              ack.version <= program.version && utcNotAfter(ack.inputTimestamp, map.cutoverAt) &&
              BigInt(Date.parse(ack.inputTimestamp)) * 1000n === utcInstant(row.occurredAt));
          }
          ruleSnapshot = ack ? { revision: ack.version, rules, inputTimestamp: ack.inputTimestamp } : { rules };
        } else check(!ack);
        const provenance = ack ? { transport: 'api', profile: 'partner', outcome: 'processed' } as const :
          classic ? { transport: classic.transport, profile: classic.profile, outcome: classic.outcome } : origin;
        await tx.insert(p.event).values({ ...base, ...provenance, mode, projectId, programId, participantId: buyerId, referralId, definitionId,
          codeId: link.codeId, occurredAt: nullable(row.occurredAt), status: row.status, businessKey, metadata: sql`${row.rawMetadata}::jsonb`, ruleSnapshot });
        if (payment) {
          check(businessKey);
          let sourceNamespaceId = namespaces.get(projectId);
          if (sourceNamespaceId === undefined) {
            sourceNamespaceId = (await apiSource(tx, projectId)).id;
            namespaces.set(projectId, sourceNamespaceId);
          }
          // The purchase trigger reserves the exact same API order as checkout.
          await tx.insert(p.purchase).values({ ...base, ...payment, projectId, programId, eventId: id, buyerId, mode, sourceNamespaceId,
            resourceType: 'order', externalResourceId: businessKey });
          if (payment.firstPaidOnly) {
            check(buyerId);
            await tx.insert(p.firstClaim).values({ projectId, buyerId, eventId: id });
          }
          Object.assign(detail, { purchaseId: id, sourceNamespaceId, orderId: businessKey, acknowledgement: ack?.evidence ?? null });
        }
        break;
      }
    }
    await batch.record(tx, { sourceTable: table, sourceId: id, disposition: 'imported', detail });
    counts[table] = (counts[table] ?? 0) + 1;
  }
  return counts;
}

export async function finalizeHistory(tx: Transaction, map: HistoryMapping) {
  // A Live slug may deliberately differ from the original /r/ prefix.
  // Bind the link to F's exact spelling and to this project's allowed origin.
  const products = new Map<string, { slug: string | null; url: string | null }>();
  for (const link of map.links.values()) {
    let product = products.get(link.projectId);
    if (!product) {
      const rows = await tx.execute<{ slug: string | null; url: string | null }>(sql`
        SELECT r.detail->>'productSlug' AS slug, p.url FROM ONLY refref_guard.transfer_receipt r
        JOIN public.project p ON p.id=r.source_id
        WHERE r.source_table='public.product' AND r.source_id=${link.projectId} AND r.disposition='imported'`);
      check(rows.length === 1 && rows[0]);
      product = rows[0];
      products.set(link.projectId, product);
    }
    check(product.slug === link.productSlug && product.url && verifiedLandingPage(link.destination, [product.url]));
  }
  check(await tx.$count(p.event, eq(p.event.outcome, 'processed')) === map.acknowledgements.size + map.classicProcessing.size);
  // Processing belongs to the event, not just one reward. Cover its complete
  // ledger after finance import. A cash sibling without exact initial evidence
  // is safe only when an immutable owner keeps it managed.
  const { commission: reward, event, owner, rule } = p;
  const net = settlementSchema.commissionNet;
  for (const proof of map.classicProcessing.values()) {
    const rows = await tx.select({ ...retainedCredit, owner: owner.userId, managed: net.payoutManaged,
      origin: rule.origin, unrestricted: sql<boolean>`coalesce(${rule.config}#>'{conditions,firstPaidOnly}', 'false'::jsonb)='false'::jsonb`,
      coupon: sql<unknown>`${reward.metadata}->'couponCode'` }).from(reward)
      .innerJoin(net, and(eq(net.projectId, reward.projectId), eq(net.id, reward.id)))
      .leftJoin(rule, and(eq(rule.id, reward.ruleId), eq(rule.programId, reward.programId), eq(rule.projectId, reward.projectId)))
      .innerJoin(event, and(eq(event.id, reward.eventId), eq(event.projectId, reward.projectId)))
      .leftJoin(owner, and(eq(owner.projectId, reward.projectId), eq(owner.participantId, reward.participantId)))
      .where(and(eq(reward.projectId, proof.projectId), eq(reward.eventId, proof.id),
        eq(event.mode, 'classic'), eq(event.outcome, proof.outcome), eq(event.transport, proof.transport), eq(event.profile, proof.profile)))
      .limit(proof.credits.length + 1);
    check(rows.length === proof.credits.length);
    const byId = index(rows);
    let outstanding = false;
    for (const credit of proof.credits) {
      const row = byId.get(credit.id);
      check(row && row.type === credit.type && row.ruleId === credit.ruleId && row.participantId === credit.participantId);
      if (credit.initial) check(isDeepStrictEqual(credit.initial, row.initial));
      if (credit.type === 'cash') {
        if (row.owner) continue;
        check(credit.initial && row.managed === false && row.origin && row.origin !== 'unresolved' && row.unrestricted);
      } else check(proof.transport === 'web' ? typeof row.coupon === 'string' && row.coupon.trim() : row.coupon === null);
      // Exact evidence proves processing, not approval. An undelivered
      // award can still be decided; either delivery marker is terminal.
      const { status, disbursedAt } = row.initial;
      if (!credit.initial) check(status === 'approved' && !disbursedAt || status === 'disbursed' && disbursedAt);
      if (status !== 'disbursed' && !disbursedAt) outstanding = true;
    }
    check(proof.purchase || outstanding);
  }
  const customIds = [...map.custom.keys()];
  for (let i = 0; i < customIds.length; i += 256) {
    const ids = customIds.slice(i, i + 256);
    check(await tx.$count(p.eventDefinition, inArray(p.eventDefinition.id, ids)) === ids.length);
  }
  const c = p.firstClaim;
  check(await tx.$count(c) === map.claims.length);
  const seen = new Set<string>();
  for (let i = 0; i < map.claims.length; i += 256) {
    const claims = map.claims.slice(i, i + 256);
    for (const { eventId } of claims) {
      check(!seen.has(eventId));
      seen.add(eventId);
    }
    const [matched] = await tx.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM jsonb_to_recordset(${JSON.stringify(claims)}::jsonb)
        AS e("projectId" text, "buyerId" text, "eventId" text)
      JOIN ${c} ON ${c.projectId}=e."projectId" AND ${c.buyerId}=e."buyerId" AND ${c.eventId}=e."eventId"`);
    check(matched?.n === claims.length);
  }
  for (const program of map.programs.values()) {
    const [current] = await tx.select().from(p.program).where(eq(p.program.id, program.id));
    check(current);
    const config = current.config as { selfService?: { termsId?: string } } | null;
    const termsId = config?.selfService?.termsId;
    if (termsId) {
      const terms = map.terms.get(termsId);
      check(terms && terms.programId === program.id);
      if (current.selfService) {
        // currentTermsId checks the latest edition, including the publication
        // pointer, immutable rules and sub-millisecond dates.
        check(terms.version === current.version && terms.mode === current.mode && await currentTermsId(tx, current) === termsId);
      }
    }
    // Validate only the live approval. Never run old purchases through this policy.
    if (current.status === 'active' && current.serverTracking) await approvedEconomics(tx, program.projectId, program.id);
  }
  for (const order of map.orders) {
    const { snapshot, projectId, programId, orderId } = order;
    const { productId, programId: campaign, codeId, codeValue, referrerParticipantId } = snapshot.attribution;
    const review = map.programs.get(programId)?.reviews.find(item => item.version === order.version);
    check(review && projectId === productId && programId === campaign);
    const { calculationVersion, firstPaidOnly, buyerDiscount, commission, pricing } = snapshot;
    const accepted = snapshot.acceptedAt;
    const days = review.economics.validityDays;
    check(isDeepStrictEqual(review.economics, { calculationVersion, firstPaidOnly, buyerDiscount, commission, currency: pricing.currency, validityDays: days }) &&
      withinWindow(accepted, review, days));
    const code = p.code;
    check(await tx.$count(code, and(eq(code.projectId, projectId), eq(code.id, codeId), eq(code.programId, programId), eq(code.code, codeValue),
      eq(code.participantId, referrerParticipantId), sql`${code.createdAt} <= ${snapshot.acceptedAt}::timestamptz`)) === 1);
    check(await tx.$count(p.purchase, and(eq(p.purchase.projectId, projectId), eq(p.purchase.externalResourceId, orderId))) === 0);
    await tx.insert(p.orderEvidence).values({ ...order, closedAt: instant(order.closedAt) });
  }
}
