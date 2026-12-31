import { createHash, type Hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Transaction } from '../service.js';
import type { Evidence, Inventory, SourcePages, SourceRecord, Sql, Tx } from './preflight.js';
import type { VerifiedMapping } from './identities.js';
import type { ClassicCredit, HistoryMapping } from './history.js';
import { auditMoney, financeRows, financeTables, type FinanceMapping } from './finance.ts';
import { identityRows, identityTables, keyLifetime, requireOrderDomains, utcInstant } from './identity-mapping.ts';
import { historyRows, historyTables } from './history-mapping.ts';

const sourceTables = [...identityTables, ...historyTables, ...financeTables];

type Fields = Record<string, unknown>;
type Counts = Record<string, Record<string, number>>;
type Difference = { code: string; table: string; count: number };
type Mapping = {
  evidence: Evidence; inventory: Inventory; snapshot: string; manifest: string;
  identities: VerifiedMapping; history: HistoryMapping; finance: FinanceMapping;
};
type Report = {
  snapshot: string; targetDigest: string; businessDigest: string; instanceDigest: string; credentialDigest: string;
  blocking: number; unexplained: number; differences: Difference[]; counts: Counts; newPayments: number;
};
const hash = () => createHash('sha256');
const digest = (text: string) => hash().update(text).digest('hex');
const fingerprint = /^[0-9a-f]{64}$/;
function requireMatch(value: unknown): asserts value {
  if (!value) throw new Error('Unverified transfer rehearsal');
}

// The caller reads one pinned PK cursor per table. Hash the original text
// columns before conversion: no loss of micros, decimals, NULLs or archives.
export function sourceHasher(counts: Record<string, string>) {
  const names = Object.keys(counts).sort();
  const states = new Map(names.map(name => [name, { sum: hash(), n: 0, last: '' }]));
  return {
    add({ table, id, values }: SourceRecord) {
      const state = states.get(table);
      requireMatch(state && id && id !== state.last && id === values.id);
      state.last = id;
      state.n++;
      state.sum.update(JSON.stringify([id, Object.keys(values).sort().map(key => [key, values[key]])])).update('\n');
    },
    digest() {
      return digest(JSON.stringify(names.map(name => {
        const state = states.get(name)!;
        requireMatch(String(state.n) === counts[name]);
        return [name, counts[name], state.sum.digest('hex')];
      })));
    },
  };
}

export async function computeSourceDigest(read: SourcePages, counts: Record<string, string>) {
  const source = sourceHasher(counts);
  for (const table of Object.keys(counts)) for await (const page of read(table)) {
    for (const row of page) source.add(row);
  }
  return source.digest();
}

type Decision = { id: string; disposition: 'imported' | 'reissued' | 'revoked' | 'archived'; detail: Fields };
type Receipt = { snapshot: string; source_table: string; source_id: string; disposition: string; detail: Fields };
const totals = () => ({ imported: 0, reissued: 0, revoked: 0, archived: 0, quarantined: 0 });
export function reconcileReceipts(snapshot: string, table: string, expected: Decision[], journal: Receipt[]) {
  const pending = new Map(expected.map(item => [item.id, item]));
  requireMatch(pending.size === expected.length && journal.length === expected.length);
  const counts = totals();
  for (const row of journal) {
    const decision = pending.get(row.source_id);
    requireMatch(decision && row.snapshot === snapshot && row.source_table === table && row.disposition === decision.disposition &&
      isDeepStrictEqual(row.detail, decision.detail));
    counts[decision.disposition]++;
    pending.delete(row.source_id);
  }
  return counts;
}

// Two independent imports rotate random credentials. The backup of the
// first target, restored elsewhere, must retain its exact private state.
export function compareRehearsals(first: Report, repeat: Report, restored: Report) {
  const runs = [first, repeat, restored];
  requireMatch(new Set(runs.map(run => run.instanceDigest)).size === 3 &&
    Object.keys(first.counts).length === sourceTables.length && sourceTables.every(table => Object.hasOwn(first.counts, table)));
  const fields = Object.keys(totals());
  for (const counts of Object.values(first.counts)) {
    requireMatch(counts.quarantined === 0 && Object.keys(counts).length === fields.length &&
      fields.every(key => Number.isSafeInteger(counts[key]) && counts[key]! >= 0));
  }
  for (const run of runs) {
    requireMatch([run.instanceDigest, run.snapshot, run.businessDigest, run.targetDigest, run.credentialDigest]
      .every(value => typeof value === 'string' && fingerprint.test(value)) &&
      run.snapshot === first.snapshot && run.businessDigest === first.businessDigest &&
      run.blocking === 0 && run.unexplained === 0 && run.newPayments === 0 && !run.differences.length &&
      isDeepStrictEqual(run.counts, first.counts));
  }
  requireMatch(first.targetDigest === restored.targetDigest && first.credentialDigest === restored.credentialDigest &&
    (first.counts['public.product']?.imported === 0 || first.credentialDigest !== repeat.credentialDigest));
  return first.businessDigest;
}

// PG can spill the sort; only opaque hashes cross the cursor. The exact
// checkpoint covers auth material, generated IDs, volatile stamps and all
// private receipts, never completion
// itself. The logical digest omits only generated fields, whose associations
// are verified separately against merchant, environment and order keys.
const logical: Record<string, string> = {
  'public.project': `CASE WHEN t.environment='sandbox' THEN (to_jsonb(t)-'created_at'-'updated_at')::text ELSE t::text END`,
  'public.project_secret': `t.project_id`,
  'public.attribution_policy_version': `(to_jsonb(t)-'id'-'created_at'-'updated_at'-'published_at'-'effective_at')::text`,
  'public.source_namespace': `(to_jsonb(t)-'id'-'updated_at')::text`,
  'partner.purchase': `(to_jsonb(t)-'source_namespace_id')::text`,
  'partner.resource_owner': `(to_jsonb(t)-'source_namespace_id')::text`,
  'refref_guard.transfer_receipt': `(to_jsonb(t)#-'{detail,sourceNamespaceId}')::text`,
};
async function captureTarget(query: (statement: string) => Promise<readonly Fields[]>,
  audit?: { business: Hash; credentials: Hash }) {
  await query(`SET LOCAL TIME ZONE 'UTC'`);
  await query(`SET LOCAL DateStyle = 'ISO, YMD'`);
  const tables = await query(`SELECT n.nspname||'.'||c.relname AS name FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','partner') AND c.relkind IN ('r','p')
    UNION ALL SELECT 'refref_guard.transfer_receipt'`);
  const exact = hash();
  for (const name of tables.map(t => t.name).sort()) {
    requireMatch(typeof name === 'string' && /^(public|partner|refref_guard)\.[a-z_]+$/.test(name));
    exact.update(name).update('\n');
    audit?.business.update(name).update('\n');
    const table = name.split('.').map(part => `"${part}"`).join('.');
    const raw = `encode(sha256(convert_to(t::text,'UTF8')),'hex') COLLATE "C"`;
    // Keep the checkpoint's stable-then-exact order even when sealing.
    // Most tables have identical projections: hash, sort and fetch once.
    const stable = logical[name] ? `,encode(sha256(convert_to(${logical[name]},'UTF8')),'hex') COLLATE "C" AS stable` : '';
    const secret = audit && name === 'public.project_secret' ? `,encode(sha256(convert_to(t.client_secret,'UTF8')),'hex') AS secret` : '';
    await query(`DECLARE transfer_rows NO SCROLL CURSOR FOR SELECT ${raw} AS exact${stable}${secret}
      FROM ONLY ${table} AS t ORDER BY ${stable ? '2,1' : '1'}`);
    let page;
    do {
      page = await query('FETCH FORWARD 256 FROM transfer_rows');
      for (const row of page) {
        exact.update(String(row.exact));
        audit?.business.update(String(stable ? row.stable : row.exact));
        if (secret) audit?.credentials.update(String(row.secret));
      }
    } while (page.length === 256);
    await query('CLOSE transfer_rows');
  }
  return exact.digest('hex');
}

export async function targetDigest(tx: Transaction) {
  // Pure evidence tools run before supply admission, without Drizzle or
  // workspace packages. Load DB dependencies only inside the admitted paths.
  const { sql } = await import('drizzle-orm');
  return captureTarget(statement => tx.execute(sql.raw(statement)));
}

export async function readCheckpoint(tx: Tx) {
  const business = hash(), credentials = hash();
  const targetDigest = await captureTarget(statement => tx.unsafe(statement), { business, credentials });
  return { targetDigest, businessDigest: business.digest('hex'), credentialDigest: credentials.digest('hex') };
}

// The regular catalog digest deliberately excludes the operator schema.
// Refuse an alias, trigger, inheritance child or recipient able to alter the
// private evidence, even if a SELECT would return plausible completion rows.
export async function assertJournal(tx: Tx | Transaction) {
  const definition = `SELECT c.relname,
    (SELECT string_agg(a.attname||':'||pg_catalog.format_type(a.atttypid,a.atttypmod),',' ORDER BY a.attnum)
      FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0) AS fields,
    (SELECT string_agg(a.attname,',' ORDER BY k.ord)
      FROM pg_catalog.pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(num,ord)
      JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num
      WHERE i.indrelid=c.oid AND i.indisprimary AND i.indisvalid AND i.indisready AND i.indislive) AS pk
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='refref_guard' AND c.relname IN ('transfer_completion','transfer_receipt')
      AND c.relkind='r' AND c.relpersistence='p' AND NOT (c.relrowsecurity OR c.relforcerowsecurity OR
        c.relhassubclass OR c.relhastriggers OR c.relhasrules OR c.relispartition)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits WHERE inhrelid=c.oid)
      AND c.relchecks=CASE c.relname WHEN 'transfer_completion' THEN 4 ELSE 5 END
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid=c.oid AND NOT convalidated)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_attrdef d WHERE d.adrelid=c.oid AND
        (c.relname<>'transfer_completion' OR d.adnum<>1 OR pg_catalog.pg_get_expr(d.adbin,d.adrelid)<>'true'))
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND
        (a.attisdropped OR NOT a.attnotnull OR a.attgenerated<>'' OR a.attidentity<>'' OR a.attacl IS NOT NULL))
      AND NOT EXISTS (SELECT FROM pg_catalog.aclexplode(c.relacl) g WHERE g.grantee<>c.relowner AND
        (g.grantee=0 OR g.is_grantable OR NOT ((pg_catalog.pg_get_userbyid(g.grantee)='transfer_reader' AND g.privilege_type='SELECT')
          OR (pg_catalog.pg_get_userbyid(g.grantee)='transfer_writer' AND g.privilege_type IN ('SELECT','INSERT')))))
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles r WHERE r.rolname IN ('refref_app','refref_demo','local_app')
        AND (pg_catalog.has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
          OR pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE')))
      AND pg_catalog.pg_get_userbyid(c.relowner) NOT IN ('transfer_reader','transfer_writer')
    ORDER BY c.relname`;
  // Drizzle is only installed for the admitted writer; the evidence reader
  // is a postgres-js transaction with no dependency on that wrapper.
  const rows = typeof tx === 'function' ? await tx.unsafe(definition) :
    await tx.execute((await import('drizzle-orm')).sql.raw(definition));
  requireMatch(rows.length === 2 && rows[0]!.relname === 'transfer_completion' && rows[0]!.pk === 'singleton' &&
    rows[0]!.fields === 'singleton:boolean,snapshot:text,manifest:text,target_digest:text' &&
    rows[1]!.relname === 'transfer_receipt' && rows[1]!.pk === 'snapshot,source_table,source_id' &&
    rows[1]!.fields === 'snapshot:text,source_table:text,source_id:text,disposition:text,detail:jsonb');
}

// Compare PostgreSQL values in their native target types, including timestamp
// precision and NULL. Only compiled relation/column names reach SQL text;
// neither source values nor operator-provided identifiers are interpolated.
const keys: Record<string, string> = {
  'partner.console_admission': 'user_id', 'partner.account_state': 'user_id', 'partner.project_policy': 'project_id',
  'partner.purchase_domain': 'project_id id', 'partner.purchase_scope': 'project_id participant_id',
  'partner.owner': 'project_id participant_id', 'partner.identity': 'project_id participant_id',
  'partner.payout_recipient': 'project_id participant_id', 'partner.program_review': 'project_id program_id version',
  'partner.code_key': 'normalized', 'partner.first_claim': 'project_id buyer_id', 'partner.order_evidence': 'project_id order_id',
  'partner.resource_owner': 'project_id source_namespace_id resource_type external_resource_id',
};

async function unmatched(tx: Tx, table: string, rows: Fields[]) {
  requireMatch(/^(public|partner)\.[a-z_]+$/.test(table));
  const identifier = table.split('.').map(part => `"${part}"`).join('.');
  const match = (keys[table] ?? 'id').split(' ').map(key => `t.${key}=e.${key}`).join(' AND ');
  let same = 't IS NOT DISTINCT FROM e';
  if (table === 'public.project') same = `(t IS NOT DISTINCT FROM e OR
    (e.environment='sandbox' AND to_jsonb(t)-'created_at'-'updated_at'=to_jsonb(e)-'created_at'-'updated_at'))`;
  if (table === 'partner.link') same = `to_jsonb(t)-'normalized_slug'=to_jsonb(e)-'normalized_slug'`;
  const [result] = await tx.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n
    FROM jsonb_populate_recordset(NULL::${identifier}, $1::text::jsonb) e
    WHERE NOT EXISTS (SELECT FROM ONLY ${identifier} t WHERE ${match} AND ${same})`, [JSON.stringify(rows)]);
  return result!.n;
}

type Projection = Pick<Mapping, 'identities' | 'history' | 'finance' | 'snapshot'> & { source: Inventory['source']['counts']; target: Inventory['target']['counts'] };

// This lower-level audit also runs against isolated synthetic fixtures. It
// cannot admit a target: verify additionally requires signed proof, the
// protected commit marker, exact checkpoint, schema and the monetary audit.
export async function auditProjection(tx: Tx, read: SourcePages, input: Projection) {
  // Keep the standalone digest and recovery tools independent of workspace
  // loading. These modules resolve beside verify in the admitted dist tree.
  const { sourceClock } = await import('./source-time.js');
  const { checkReviews } = await import('./history.js');
  const { frozenCommissionSchema } = await import('@refref/api-contracts/v1');
  const { identities: ids, history, finance, source, target, snapshot } = input;
  requireOrderDomains(ids, history);
  const utc = sourceClock(ids.timeBasis);
  requireMatch(isDeepStrictEqual(Object.keys(source).sort(), [...sourceTables].sort()));
  const hasher = sourceHasher(source);
  const counts: Counts = {};
  const expected: Record<string, number> = {};
  const differences: Difference[] = [];
  const custom = new Map<string, string[]>();
  let purchaseDefinition: string | null = null;
  let received = 0, acknowledgements = 0, classicEvents = 0, actions = 0;
  const reconciled = new Set<string>();
  const untracked = new Set<string>();
  const classicCredits = new Map<string, { eventId: string; credit: ClassicCredit }>();
  for (const proof of history.classicProcessing.values()) for (const credit of proof.credits) {
    requireMatch(!classicCredits.has(credit.id));
    classicCredits.set(credit.id, { credit, eventId: proof.id });
  }
  function difference(code: string, table: string, count: number) {
    if (!count) return;
    const existing = differences.find(item => item.table === table && item.code === code);
    if (existing) existing.count += count;
    else differences.push({ code, table, count });
  }
  const projections = new Map<string, Fields[]>();
  function add(name: string, row: Fields) {
    const rows = projections.get(name);
    if (rows) rows.push(row);
    else projections.set(name, [row]);
  }
  async function flush() {
    for (const [name, rows] of projections) {
      expected[name] = (expected[name] ?? 0) + rows.length;
      for (let i = 0; i < rows.length; i += 256) {
        difference('FIELDS', name, await unmatched(tx, name, rows.length <= 256 ? rows : rows.slice(i, i + 256)));
      }
    }
    projections.clear();
  }

  for (const table of sourceTables) {
    const total = totals();
    counts[table] = total;
    for await (const page of read(table)) {
      const decisions: Decision[] = [];
      const pks = page.map(row => {
        requireMatch(row.table === table);
        hasher.add(row);
        return row.id;
      });
      const receipts = await tx<Receipt[]>`SELECT snapshot, source_table, source_id, disposition, detail
        FROM ONLY refref_guard.transfer_receipt WHERE snapshot=${snapshot} AND source_table=${table}
        AND source_id=ANY(${tx.array(pks)}::text[])`;
      received += receipts.length;
      const decision = (id: string, detail: Fields, disposition: Decision['disposition'] = 'imported') => {
        decisions.push({ id, disposition, detail: { ...detail, archiveRef: ids.archiveRef } });
      };
      if (table === 'public.product_secret') {
        // Compare both columns across all environments, not just against the
        // old credential for the same project. Never copy a bearer value.
        const old = page.flatMap(row => [row.values.client_id, row.values.client_secret])
          .filter((value): value is string => typeof value === 'string').map(digest);
        const [result] = await tx`SELECT count(*)::int AS n FROM public.project_secret
          WHERE encode(sha256(convert_to(client_secret,'UTF8')),'hex')=ANY(${tx.array(old)}::text[])
          OR encode(sha256(convert_to(client_id,'UTF8')),'hex')=ANY(${tx.array(old)}::text[])`;
        difference('OLD_SECRET', 'public.project_secret', Number(result!.n));
      }
      if (identityTables.some(name => name === table)) {
        for (const row of identityRows(page, utc)) {
          const { id } = row;
          const base = 'createdAt' in row ? { id, created_at: row.createdAt, updated_at: row.updatedAt } : { id };
          switch (row.table) {
            case 'public.user': {
              const admission = ids.users.get(id)?.admission;
              const enabled = admission === 'merchant', service = row.role === 'service';
              requireMatch(admission && service === (admission === 'service'));
              add('public.user', { ...base, name: row.name, email: row.email, email_verified: row.emailVerified, image: row.image });
              add('partner.account_state', { user_id: id, service, banned: row.banned, ban_reason: row.banReason, ban_expires: row.banExpires });
              add('partner.console_admission', { user_id: id, enabled });
              decision(id, { enabled, service });
              break;
            }
            case 'public.account':
              add('public.account', { ...base, account_id: row.accountId, provider_id: row.providerId, user_id: row.userId });
              decision(id, { userId: row.userId, action: row.providerId === 'credential' ? 'reset' : 'new-consent' });
              break;
            case 'public.org':
              add('public.workspace', { ...base, name: row.name, slug: row.slug, logo: row.logo, metadata: row.metadata });
              decision(id, { workspaceId: id });
              break;
            case 'public.org_user': {
              const member = ids.members.get(id);
              requireMatch(member && member.userId === row.userId && member.orgId === row.orgId && member.role === row.role);
              const admission = ids.users.get(row.userId)?.admission;
              requireMatch(admission === 'service' || admission === 'merchant');
              if (admission === 'merchant') add('public.workspace_member', { ...base, workspace_id: row.orgId, user_id: row.userId, role: row.role });
              decision(id, { workspaceId: row.orgId, userId: row.userId, role: row.role }, admission === 'merchant' ? 'imported' : 'archived');
              break;
            }
            case 'public.product': {
              const project = ids.projects.get(id);
              requireMatch(project && project.orgId === row.orgId);
              const common = { name: row.name, workspace_id: row.orgId, logo: row.logo, url: row.url, android_redirect: false,
                ios_interstitial: false, qualifying_event_types: ['signup', 'purchase'] };
              add('public.project', { ...common, ...base, slug: project.liveSlug, environment: 'live',
                metadata: JSON.stringify({ refref: row.onboarding, targetAudience: row.targetAudience }) });
              add('public.project', { ...common, id: project.sandboxId, live_project_id: id, slug: project.sandboxSlug, environment: 'sandbox' });
              decision(id, { workspaceId: row.orgId, projectId: id, sandboxId: project.sandboxId, productSlug: row.slug });
              break;
            }
            case 'public.product_user': case 'public.program_user': {
              const proof = row.table === 'public.product_user' ? ids.productUsers.get(id) : ids.programUsers.get(id);
              requireMatch(proof && proof.role === row.role && proof.userId === row.userId && (row.table === 'public.product_user'
                ? proof.productId === row.productId : 'programId' in proof && proof.programId === row.programId &&
                  history.programs.get(row.programId)?.projectId === proof.productId));
              const workspaceId = ids.projects.get(proof.productId)?.orgId;
              requireMatch(workspaceId);
              decision(id, { ...proof, workspaceId }, 'archived');
              break;
            }
            case 'public.participant': {
              const projectId = row.productId, proof = ids.participants.get(id);
              requireMatch(proof && proof.productId === projectId);
              if (proof.origin === 'archive-unused') {
                requireMatch(!row.externalId && !row.ownerUserId && !row.payoutRecipient && !row.firstPurchaseEventId && proof.decisionRef);
                decision(id, { projectId, reason: 'approved-unused' }, 'archived');
                break;
              }
              requireMatch((row.externalId === null || row.externalId === proof.externalId) && row.ownerUserId === proof.ownerUserId);
              const kind = proof.origin === 'tenant' ? 'group' : 'individual';
              const person = { project_id: projectId, participant_id: id };
              add('public.participant', { ...base, project_id: projectId, kind, external_id: proof.externalId, name: row.name,
                email: row.email, provenance: { principal: 'system:transfer', operation: 'import' } });
              add('partner.identity', { ...person, created_at: row.createdAt, kind, external_id: proof.externalId, origin: proof.origin,
                user_id: proof.origin === 'console' ? row.ownerUserId : null });
              if (row.ownerUserId) add('partner.owner', { ...person, kind: 'individual', user_id: row.ownerUserId,
                verified_by: row.ownershipVerifiedBy, verified_at: row.ownershipVerifiedAt, evidence: row.ownershipEvidence });
              if (row.payoutRecipient !== null) add('partner.payout_recipient', { ...person, recipient: row.payoutRecipient });
              if (row.firstPurchaseEventId) add('partner.first_claim', { project_id: projectId, buyer_id: id,
                event_id: row.firstPurchaseEventId, first_paid_only: true });
              decision(id, { projectId, kind, origin: proof.origin, firstPurchaseEventId: row.firstPurchaseEventId });
              break;
            }
            case 'public.invitation':
              decision(id, { orgId: row.orgId, productId: row.productId, status: row.status, role: row.role, inviterId: row.inviterId,
                expiresAt: row.expiresAt, requiresAdminReview: row.status === 'pending' && utcInstant(row.expiresAt) > utcInstant(ids.cutoverAt) }, 'archived');
              break;
            case 'public.apikey': {
              const key = ids.keys.get(id);
              requireMatch(key && key.referenceId === row.referenceId && key.expiresAt === row.expiresAt && key.enabled === row.enabled);
              decision(id, { ...key, ...keyLifetime(row, ids.cutoverAt), configId: row.configId, rateLimitEnabled: row.rateLimitEnabled,
                rateLimitMax: row.rateLimitMax, rateLimitTimeWindow: row.rateLimitTimeWindow }, 'revoked');
              break;
            }
            case 'public.product_secret': decision(id, { projectId: row.productId }, 'revoked'); break;
            case 'public.session': case 'public.verification': decision(id, {}, 'revoked'); break;
          }
        }
      } else if (historyTables.some(name => name === table)) {
        const links = table === 'public.event' ? await tx<{ id: string; code_id: string | null; namespace: string | null }[]>`
          SELECT e.id,r.code_id,n.id AS namespace FROM partner.event e
            LEFT JOIN partner.referral r ON r.project_id=e.project_id AND r.id=e.referral_id
            LEFT JOIN public.source_namespace n ON n.project_id=e.project_id AND n.provider='api' AND n.account_key='default'
          WHERE e.id=ANY(${tx.array(pks)}::text[])` : [];
        const byEvent = new Map(links.map(link => [link.id, link]));
        for (const row of historyRows(page, utc)) {
          const { id } = row;
          const base = { id, created_at: row.createdAt, updated_at: row.updatedAt };
          const detail: Fields = { targetId: id };
          if ('projectId' in row) detail.projectId = row.projectId;
          switch (row.table) {
            case 'public.program': {
              const proof = history.programs.get(id);
              requireMatch(proof && proof.projectId === row.projectId && proof.templateId === row.templateId);
              checkReviews(proof);
              const review = proof.reviews.find(r => r.version === proof.version);
              const enrollment = row.config?.selfService as { enabled?: boolean } | undefined;
              const rewards = row.config?.rewardConfig as Fields | undefined;
              if (proof.mode === 'classic' && !review && row.config?.serverTracking === undefined &&
                (rewards?.firstPaidOnly === undefined || rewards.firstPaidOnly === false)) untracked.add(id);
              add('partner.program', { ...base, project_id: row.projectId, template_id: row.templateId, name: row.name,
                version: proof.version, revision: proof.revision, mode: proof.mode, status: row.status, config: row.config,
                start_date: row.startDate, end_date: row.endDate, self_service: enrollment?.enabled ?? false,
                server_tracking: !!review, approved_by: review?.approvedBy, approved_at: review?.approvedAt, approved_economics: review?.economics });
              for (const r of proof.reviews) add('partner.program_review', { project_id: row.projectId, program_id: id,
                version: r.version, approved_by: r.approvedBy, approved_at: r.approvedAt, start_date: r.startDate,
                end_date: r.endDate, digest: r.digest, economics: r.economics, reward_config: r.rewardConfig,
                effective_rules: r.effectiveRules, confirmation: r.confirmation });
              detail.version = proof.version;
              break;
            }
            case 'public.reward_rule': {
              const proof = history.rules.get(id);
              requireMatch(proof && proof.programId === row.programId && proof.projectId === history.programs.get(row.programId)?.projectId);
              add('partner.rule', { ...base, project_id: proof.projectId, program_id: row.programId, name: row.name, description: row.description,
                origin: proof.origin, type: row.type, config: proof.effectiveConfig, priority: row.priority, is_active: row.isActive });
              detail.projectId = proof.projectId;
              detail.origin = proof.origin;
              break;
            }
            case 'public.program_terms': {
              const proof = history.terms.get(id);
              requireMatch(proof && proof.fingerprint === row.fingerprint && proof.projectId === row.projectId && proof.programId === row.programId);
              const raw: unknown = JSON.parse(row.commission);
              const parsed = frozenCommissionSchema.safeParse(raw);
              requireMatch(parsed.success && isDeepStrictEqual(parsed.data, raw));
              const commission = parsed.data;
              const rewardConfig: unknown = JSON.parse(row.rewardConfig);
              const review = history.programs.get(row.programId)?.reviews.find(r => r.version === proof.version);
              if (review) requireMatch(review.startDate === row.startDate && review.endDate === row.endDate &&
                isDeepStrictEqual(review.rewardConfig, rewardConfig) && isDeepStrictEqual(review.economics.commission, commission));
              add('partner.terms', { ...base, project_id: row.projectId, program_id: row.programId, body: row.body, version: proof.version,
                mode: proof.mode, economics: review?.economics ?? { rewardConfig, commission },
                source_edition: { fingerprint: row.fingerprint, rewardConfig, commission },
                effective_rules: review?.effectiveRules ?? commission.rules.map(r => ({ id: r.ruleId, type: 'cash', priority: r.priority, config: r.config })),
                start_date: row.startDate, end_date: row.endDate, fingerprint: review?.digest ?? row.fingerprint, published_by: row.publishedBy });
              detail.fingerprint = row.fingerprint;
              break;
            }
            case 'public.program_acceptance':
              add('partner.acceptance', { ...base, project_id: row.projectId, program_id: row.programId,
                participant_id: row.participantId, user_id: row.userId, terms_id: row.termsId });
              break;
            case 'public.refcode':
              add('partner.code', { ...base, project_id: row.projectId, program_id: row.programId, participant_id: row.participantId,
                code: row.code, is_active: row.isActive });
              add('partner.code_key', { normalized: row.code, engine: 'partner' });
              break;
            case 'public.reflink': {
              const proof = history.links.get(id);
              requireMatch(proof && proof.projectId === row.projectId && proof.codeId === row.codeId);
              add('partner.link', { ...base, project_id: row.projectId, code_id: row.codeId, slug: row.slug,
                product_slug: proof.productSlug, destination: proof.destination });
              break;
            }
            case 'public.referral':
              add('partner.referral', { ...base, project_id: row.projectId, program_id: row.programId, referrer_id: row.referrerId,
                external_id: row.externalId, code_id: row.codeId, applied_code: row.appliedCode, name: row.name, email: row.email });
              break;
            case 'public.event_definition':
              if (row.type === 'purchase') purchaseDefinition = id;
              add('partner.event_definition', { ...base, name: row.name, description: row.description, type: row.type,
                config: row.config === null ? null : JSON.parse(row.config) });
              for (const project of history.custom.get(id)?.projectIds ?? []) {
                const definitions = custom.get(project);
                if (definitions) definitions.push(id);
                else custom.set(project, [id]);
              }
              break;
            case 'public.event': {
              const link = byEvent.get(id);
              const ack = history.acknowledgements.get(id);
              const classic = history.classicProcessing.get(id);
              const metadata = row.metadata;
              const frozen = metadata?.schemaVersion === 2;
              const referral = frozen ? metadata.referralSnapshot as { firstPaidOnly: boolean; commission: { rules: unknown[] } } : null;
              const purchase = purchaseDefinition === row.definitionId;
              const mode = frozen ? 'frozen' : 'classic';
              const order = row.businessKey ?? (purchase ? metadata?.orderId : null);
              if (ack) {
                requireMatch(frozen && purchase && ack.projectId === row.projectId && ack.programId === row.programId &&
                  ack.orderId === order && ack.buyerId === row.participantId);
                acknowledgements++;
              }
              if (classic) {
                requireMatch(!frozen && !ack && classic.projectId === row.projectId && classic.programId === row.programId &&
                  !!classic.purchase === purchase);
                if (classic.purchase) {
                  requireMatch(metadata?.schemaVersion === 1 && metadata.orderId === order &&
                    isDeepStrictEqual(classic.purchase, { buyerId: row.participantId, definitionId: row.definitionId,
                      referralId: row.referralId, codeId: link?.code_id, metadata }));
                  if (classic.transport === 'api') {
                    const buyer = row.participantId && ids.participants.get(row.participantId);
                    const data = metadata.customData as Fields | undefined;
                    requireMatch(metadata.source === 'api' && typeof metadata.orderAmount === 'number' && metadata.orderAmount > 0 &&
                      typeof data?.userId === 'string' && data.userId.trim() && typeof data.currency === 'string' && data.currency.trim());
                    if (row.participantId === null) requireMatch(row.referralId === null && !classic.credits.length);
                    else requireMatch(buyer && buyer.origin !== 'archive-unused' && buyer.productId === row.projectId && data.userId === buyer.externalId);
                  }
                  reconciled.add(id);
                }
                classicEvents++;
                detail.classicProcessing = classic.evidence;
              }
              const rules = referral?.commission.rules;
              add('partner.event', { ...base, project_id: row.projectId, program_id: row.programId, participant_id: row.participantId,
                referral_id: row.referralId, code_id: link?.code_id, definition_id: row.definitionId, mode, invoice: false,
                profile: ack ? 'partner' : classic?.profile ?? 'unknown', transport: ack ? 'api' : classic?.transport ?? 'unknown',
                outcome: ack || classic ? 'processed' : 'unknown',
                status: row.status, status_revision: 0, occurred_at: row.occurredAt, business_key: order, metadata,
                rule_snapshot: ack ? { revision: ack.version, rules, inputTimestamp: ack.inputTimestamp } :
                  frozen ? { rules } : classic ? { revision: null, rules: classic.credits, ...(classic.purchase && { purchase: {
                    ...classic.purchase, projectId: row.projectId, programId: row.programId, eventId: id,
                    transport: classic.transport, profile: classic.profile } }) } : null });
              if (purchase) {
                requireMatch(link?.namespace && typeof order === 'string' && order.trim());
                const resource = { project_id: row.projectId, source_namespace_id: link.namespace, resource_type: 'order', external_resource_id: order };
                add('partner.purchase', { ...base, ...resource, event_id: id, program_id: row.programId, buyer_id: row.participantId,
                  mode, paid_minor: frozen ? metadata.orderAmountMinor : null, currency: frozen ? metadata.currency : null,
                  first_paid_only: referral?.firstPaidOnly ?? false });
                add('partner.resource_owner', { ...resource, engine: 'partner', purchase_id: id, partner_purchase_id: id });
                Object.assign(detail, { purchaseId: id, sourceNamespaceId: link.namespace, orderId: order, acknowledgement: ack?.evidence ?? null });
              }
              break;
            }
          }
          decision(id, detail);
        }
      } else {
        for (const row of page) {
          if (table === 'public.payout') {
            requireMatch(row.values.audit && row.values.product_id);
            const audit: unknown = JSON.parse(row.values.audit);
            requireMatch(Array.isArray(audit) && audit.length >= 1 && audit.length <= 3);
            actions += audit.length;
            decision(row.id, { targetId: row.id, projectId: row.values.product_id });
          } else {
            const program = row.values.program_id && history.programs.get(row.values.program_id);
            requireMatch(program);
            const detail: Fields = { targetId: row.id, projectId: program.projectId };
            const eventId = row.values.event_id;
            const classic = eventId && history.classicProcessing.get(eventId);
            if (classic) {
              // Check the original F credits independently of the restored
              // event snapshot. auditMoney compares the complete target rows.
              const entry = classicCredits.get(row.id);
              requireMatch(entry && entry.eventId === eventId);
              const { credit } = entry;
              requireMatch(classic.programId === program.id && classic.projectId === program.projectId &&
                credit.participantId === row.values.participant_id && credit.ruleId === row.values.reward_rule_id &&
                credit.type === row.values.reward_type && history.rules.get(credit.ruleId)?.programId === program.id);
              const metadata: unknown = row.values.metadata == null ? null : JSON.parse(row.values.metadata);
              if (credit.initial) {
                const [award] = financeRows([row], utc);
                requireMatch(award?.table === 'public.reward' && isDeepStrictEqual(credit.initial, {
                  amountMinor: award.amountMinor?.toString() ?? null, currency: award.currency, status: award.initialStatus,
                  disbursedAt: award.disbursedAt, metadata }));
              } else requireMatch(!classic.purchase);
              const party = ids.participants.get(credit.participantId);
              requireMatch(party && party.origin !== 'archive-unused' && party.productId === program.projectId);
              if (credit.type === 'cash' && !party.ownerUserId) {
                const rule = history.rules.get(credit.ruleId)!;
                const conditions = rule.effectiveConfig.conditions as Fields | undefined;
                requireMatch(credit.initial && untracked.has(program.id) && rule.origin !== 'unresolved' &&
                  (conditions?.firstPaidOnly === undefined || conditions.firstPaidOnly === false));
              } else if (credit.type === 'discount') {
                const coupon = metadata && typeof metadata === 'object' && 'couponCode' in metadata ? metadata.couponCode : null;
                requireMatch(classic.transport === 'web' ? typeof coupon === 'string' && coupon.trim() : coupon == null);
              }
              if (credit.type === 'discount' || !party.ownerUserId) {
                const { status, disbursed_at } = row.values;
                if (!credit.initial) requireMatch(status === 'approved' && disbursed_at === null ||
                  status === 'disbursed' && disbursed_at != null);
                if (status !== 'disbursed' && disbursed_at === null) reconciled.add(classic.id);
              }
              classicCredits.delete(row.id);
            }
            if (row.values.event_id === null || row.values.reward_rule_id === null) {
              const proof = finance.manual.get(row.id);
              requireMatch(proof);
              detail.manualEvidence = proof.evidence;
            }
            decision(row.id, detail);
          }
        }
      }
      const checked = reconcileReceipts(snapshot, table, decisions, receipts);
      for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += checked[key];
      await flush();
    }
    requireMatch(String(Object.values(total).reduce((a, b) => a + b, 0)) === source[table]);
  }
  const [journal] = await tx`SELECT count(*)::text AS n FROM ONLY refref_guard.transfer_receipt`;
  requireMatch(journal!.n === String(received) && acknowledgements === history.acknowledgements.size &&
    classicEvents === history.classicProcessing.size && reconciled.size === classicEvents && !classicCredits.size);
  for (const project of ids.projects.values()) {
    const project_id = project.id;
    add('partner.project_policy', { project_id, customer_kind: project.customerKind, ingress: project.ingress,
      mixed_evidence: project.mixedEvidence, custom_definition_ids: custom.get(project_id) ?? [], landing_origins: [] });
    for (const domain of project.domains) {
      add('partner.purchase_domain', { project_id, id: domain.id, engine: domain.engine, evidence: domain.evidence });
      for (const participant_id of domain.participantIds) {
        add('partner.purchase_scope', { project_id, participant_id, domain_id: domain.id });
        if (projections.get('partner.purchase_scope')!.length === 256) await flush();
      }
    }
    if ((projections.get('partner.project_policy')?.length ?? 0) >= 256) await flush();
  }
  for (const order of history.orders) {
    add('partner.order_evidence', { project_id: order.projectId, program_id: order.programId, version: order.version,
      order_id: order.orderId, external_id: order.externalId, snapshot: order.snapshot, closed_at: order.closedAt, evidence: order.evidence });
    if (projections.get('partner.order_evidence')!.length === 256) await flush();
  }
  await flush();

  // Counts alone could miss two secrets on one environment, a shared client,
  // or an API namespace reassigned to another project.
  const [invariants] = await tx`
    SELECT (SELECT count(*)::int FROM public.project p WHERE
      (SELECT count(*) FROM public.project_secret s WHERE s.project_id=p.id
        AND s.client_id ~ '^[0-9a-f]{24}$' AND s.client_secret ~ '^[0-9a-f]{64}$')<>1 OR
      (SELECT count(*) FROM public.attribution_policy_version v WHERE v.project_id=p.id AND v.version=1
        AND v.author='system:transfer' AND v.window_days=90 AND NOT v.referee_must_be_new AND v.selection_mode='last_touch'
        AND v.preservation_mode='preserve_recorded_lead' AND v.effective_at=v.published_at)<>1) AS projects,
      (SELECT (count(*)-least(count(DISTINCT client_id),count(DISTINCT client_secret)))::int FROM public.project_secret) AS duplicate,
      (SELECT count(*)::int FROM partner.link l WHERE NOT EXISTS (
        SELECT FROM ONLY refref_guard.transfer_receipt r WHERE r.snapshot=${snapshot}
          AND r.source_table='public.product' AND r.source_id=l.project_id AND r.detail->>'productSlug'=l.product_slug
      )) AS links,
      (SELECT count(DISTINCT project_id)::int FROM partner.purchase) AS namespaces,
      (SELECT count(*)::int FROM public.source_namespace n JOIN public.project p ON p.id=n.project_id
        WHERE n.provider<>'api' OR n.account_key<>'default' OR n.created_at<>p.created_at AT TIME ZONE 'UTC') AS sources,
      (SELECT count(*)::int FROM partner.payout WHERE import_evidence IS NULL) AS new_payouts`;
  difference('ENVIRONMENT', 'public.project', Number(invariants!.projects));
  difference('SHARED_SECRET', 'public.project_secret', Number(invariants!.duplicate));
  difference('PRODUCT_SLUG', 'partner.link', Number(invariants!.links));
  difference('SOURCE', 'public.source_namespace', Number(invariants!.sources));
  expected['public.project_secret'] = expected['public.attribution_policy_version'] = ids.projects.size * 2;
  expected['public.source_namespace'] = Number(invariants!.namespaces);
  expected['partner.commission'] = Number(source['public.reward']);
  expected['partner.payout'] = Number(source['public.payout']);
  // auditMoney checks every action against the source payout timeline.
  expected['partner.payout_action'] = actions;
  const newPayments = Number(invariants!.new_payouts) + Number(target['public.reward_fulfillment']) +
    Number(target['public.purchase']) + Math.max(0, Number(target['partner.purchase']) - (expected['partner.purchase'] ?? 0));
  requireMatch(Number.isSafeInteger(newPayments) && newPayments >= 0);
  for (const [name, n] of Object.entries(target)) {
    requireMatch(Number.isSafeInteger(Number(n)));
    difference('COUNT', name, Math.abs(Number(n) - (expected[name] ?? 0)));
  }
  for (const name of Object.keys(expected)) requireMatch(Object.hasOwn(target, name));
  return { counts, differences, newPayments, sourceDigest: hasher.digest() };
}

export async function verify(source: Sql, target: Sql, mapping: Mapping): Promise<Report> {
  // Admission is process-local: resolve the exact same preflight module as
  // the CLI, without importing a driver in standalone evidence checks.
  const { extract, inspectTransactions, pages, readOnly, rehearsalInputs } = await import('./preflight.js');
  const { matchAcknowledgements, matchProgramScopes, mappedBlockers, transferMode } = await import('./rehearsal-policy.js');
  const { evidence, inventory, snapshot, manifest, identities, history, finance } = mapping;
  matchAcknowledgements(history.acknowledgements, finance.acknowledgements);
  matchProgramScopes(identities, history.programs);
  const approved = rehearsalInputs(evidence);
  requireMatch(approved.snapshot === snapshot && approved.manifest === manifest && source !== target);
  return readOnly(source, src => readOnly(target, async dst => {
    for (const tx of [src, dst]) {
      await tx`SET LOCAL TIME ZONE 'UTC'`;
      await tx`SET LOCAL DateStyle = 'ISO, YMD'`;
    }
    const [reader] = await src`SELECT current_user='transfer_reader' AND current_database()='refref_source' AS allowed`;
    const [reviewer] = await dst`SELECT current_user='transfer_reader' AND current_database()='refref_target' AS allowed`;
    requireMatch(reader?.allowed && reviewer?.allowed);
    const current = await inspectTransactions(src, dst, evidence);
    const blockers = mappedBlockers(current.blockers, current.source.counts['public.participant'], identities.participants.size);
    requireMatch(current.stage === 'F' && current.timeBasis && current.source.checkpoint === inventory.source.checkpoint &&
      isDeepStrictEqual(current.source.counts, inventory.source.counts) && current.target.schema === inventory.target.schema &&
      blockers.every(issue => issue === 'TARGET_NOT_EMPTY'));
    for (const document of [identities, history, finance]) requireMatch(document.checkpoint === current.source.checkpoint &&
      document.sourceCatalog === current.source.schema && document.timeBasis === current.timeBasis &&
      document.archiveRef === identities.archiveRef && document.cutoverAt === identities.cutoverAt);
    await assertJournal(dst);
    const completed = await dst<{ singleton: boolean; snapshot: string; manifest: string; target_digest: string }[]>`
      SELECT singleton,snapshot,manifest,target_digest FROM ONLY refref_guard.transfer_completion LIMIT 2`;
    requireMatch(completed.length === 1 && completed[0]!.singleton === true && completed[0]!.manifest === manifest);
    transferMode('verify', blockers, completed[0]!.snapshot, snapshot);
    const checkpoint = await readCheckpoint(dst);
    requireMatch(checkpoint.targetDigest === completed[0]!.target_digest);
    const tables = extract('F').steps.at(-1)!.tables;
    const result = await auditProjection(dst, name => pages(src, name, tables, tables), {
      identities, history, finance, snapshot, source: current.source.counts, target: current.target.counts,
    });
    requireMatch(result.sourceDigest === evidence.sourceDigest);
    await auditMoney(src, dst, finance);
    const [instance] = await dst`SELECT system_identifier::text AS cluster,
      (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS db FROM pg_control_system()`;
    requireMatch(instance?.cluster && instance.db);
    const { differences, newPayments, counts } = result;
    const unexplained = differences.reduce((sum, item) => sum + item.count, 0);
    return { ...checkpoint, businessDigest: digest(`${snapshot}:${current.target.schema}:${checkpoint.businessDigest}`),
      instanceDigest: digest(`${instance.cluster}:${instance.db}`), snapshot, blocking: unexplained + newPayments,
      unexplained, differences, counts, newPayments };
  }));
}
