import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { settlementSchema } from '@refref/coredb';
import type { Transaction } from '../service.js';
import type { Counts, IdentityBatch } from './identities.js';
import { utcInstant } from './identity-mapping.ts';
import type { SourceRecord, Tx } from './preflight.js';

export const financeTables = ['public.reward', 'public.payout'] as const;
type Fields = Record<string, unknown>;
type Payout = typeof settlementSchema.payout.$inferSelect;
type Status = Payout['status'];
type Action = { status: Status; at: string; actorId: string; reason?: string };
type Common = { id: string; participantId: string; createdAt: string; updatedAt: string };
type RewardRow = Common & { table: 'public.reward'; programId: string; eventId: string | null; ruleId: string | null;
  type: string; initialStatus: string; amountMinor: bigint | null; currency: string | null; metadata: string | null; disbursedAt: string | null };
type PayoutRow = Common & Omit<Payout, 'createdAt' | 'updatedAt' | 'completedAt' | 'importEvidence' |
  'paymentAndNoRefundVerified' | 'transferNotExecutedVerified'> & { table: 'public.payout'; completedAt: string | null; audit: Action[] };
type Proof = Fields & { id: string; evidence: string };
type Proofs = ReadonlyMap<string, Proof>;
export type FinanceMapping = {
  sourceCatalog: string; checkpoint: string; archiveRef: string; timeBasis: string; cutoverAt: string;
  manual: Proofs; payouts: Proofs; acknowledgements: Proofs;
};
export type FinanceBatch = Pick<IdentityBatch, 'inventory' | 'record'> & {
  mapping: FinanceMapping; rows: readonly (RewardRow | PayoutRow)[];
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unresolved transfer finance');
}
function text(value: unknown): string {
  check(typeof value === 'string' && value.trim());
  return value;
}
function shape(value: unknown, fields: string): asserts value is Fields {
  const keys = fields.split(' ');
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(k => Object.hasOwn(value, k)));
}
function proof(value: unknown, fields: string): asserts value is Proof {
  shape(value, `id evidence ${fields}`);
  text(value.id);
  text(value.evidence);
}
function proofs(rows: unknown, fields: string): Proofs {
  check(Array.isArray(rows));
  const index = new Map<string, Proof>();
  for (const row of rows) {
    proof(row, fields);
    check(!index.has(row.id));
    index.set(row.id, row);
  }
  return index;
}

// The standalone evidence reader runs without application modules. Narrow
// the F vocabulary to the native payout type on both input paths.
function checkCurrency(value: unknown): asserts value is Payout['currency'] {
  check(value === 'USD' || value === 'EUR' || value === 'GBP' || value === 'RUB');
}
function checkExecution(status: unknown, assignedTo: unknown, namespace: unknown, reference: unknown): asserts status is Status {
  check(status === 'requested' || status === 'processing' || status === 'completed' || status === 'rejected');
  if (assignedTo === null) check((status === 'requested' || status === 'rejected') && namespace === null);
  else check(status !== 'requested' && text(assignedTo) && text(namespace).trim() === namespace);
  check(status === 'completed' ? text(reference) : reference === null);
}

function payoutMinor(value: unknown) {
  const amount = text(value);
  check(/^[1-9]\d{0,15}$/.test(amount));
  const minor = BigInt(amount);
  check(minor <= 9007199254740991n);
  return minor;
}

// The independently admitted supplement binds exceptional rewards, external
// execution outcomes and the *observed* H replies. Never infer them from F.
export function parseFinanceMapping(bytes: Buffer, approvedSha256: string): FinanceMapping {
  check(createHash('sha256').update(bytes).digest('hex') === approvedSha256);
  const doc: unknown = JSON.parse(bytes.toString('utf8'));
  check(Buffer.from(JSON.stringify(doc)).equals(bytes));
  shape(doc, 'sourceCatalog checkpoint archiveRef timeBasis cutoverAt manual payouts acknowledgements');
  const sourceCatalog = text(doc.sourceCatalog), checkpoint = text(doc.checkpoint), cutoverAt = text(doc.cutoverAt);
  check(/^[0-9a-f]{64}$/.test(sourceCatalog) && /^\d+:\d+:(?:\d+(?:,\d+)*)?$/.test(checkpoint));
  utcInstant(cutoverAt);
  const account = 'projectId participantId currency amountMinor';
  const manual = proofs(doc.manual, `${account} programId`);
  for (const row of manual.values()) {
    check(text(row.projectId) && text(row.participantId) && text(row.programId));
    check(row.amountMinor === null || /^(0|-?[1-9]\d{0,9})$/.test(text(row.amountMinor)));
    if (row.currency === null) check(row.amountMinor === null);
    else checkCurrency(row.currency);
  }
  const payouts = proofs(doc.payouts, `${account} status assignedTo executionNamespace externalReference outcome`);
  for (const row of payouts.values()) {
    check(text(row.projectId) && text(row.participantId));
    checkCurrency(row.currency);
    payoutMinor(row.amountMinor);
    checkExecution(row.status, row.assignedTo, row.executionNamespace, row.externalReference);
    check(row.outcome === (row.status === 'completed' ? 'paid-no-refund' : 'unexecuted'));
  }
  return { sourceCatalog, checkpoint, cutoverAt, archiveRef: text(doc.archiveRef), timeBasis: text(doc.timeBasis),
    manual, payouts, acknowledgements: proofs(doc.acknowledgements, 'ack') };
}

function rewardMinor(amount: string | null) {
  if (amount === null) return null;
  // F numeric(10,2) projects as plain decimal text. Never parse through Number.
  const match = /^(-?)(\d{1,8})(?:\.(\d{1,2}))?$/.exec(amount);
  check(match);
  return BigInt(`${match[1]}${match[2]}${(match[3] ?? '').padEnd(2, '0')}`);
}
function payoutRow(values: SourceRecord['values'], base: Common, completedAt: string | null): PayoutRow {
  const { status, currency } = values;
  const optional = (key: string) => values[key] === null ? null : text(values[key]);
  const assignedTo = optional('assigned_to'), executionNamespace = optional('execution_namespace');
  const executionMethod = optional('execution_method'), provider = optional('provider');
  const confirmedBy = optional('confirmed_by'), confirmationKey = optional('confirmation_key'), externalReference = optional('external_reference');
  checkExecution(status, assignedTo, executionNamespace, externalReference);
  checkCurrency(currency);
  const amountMinor = payoutMinor(values.amount_minor);
  const requestedBy = text(values.requested_by);
  const snapshot: unknown = JSON.parse(text(values.recipient));
  shape(snapshot, 'name details providedBy providedAt');
  const recipient = { name: text(snapshot.name), details: text(snapshot.details), providedBy: text(snapshot.providedBy), providedAt: text(snapshot.providedAt) };
  check(recipient.providedBy === requestedBy);
  const assigned = assignedTo !== null;
  check(assigned ? executionMethod === 'manual' && provider === 'manual' : executionMethod === null && provider === null);
  const created = utcInstant(base.createdAt);
  const completed = completedAt === null ? null : utcInstant(completedAt);
  if (status === 'completed') {
    check(confirmedBy === assignedTo && confirmationKey && completed !== null &&
      completed >= created && completed <= utcInstant(base.updatedAt));
  } else check(confirmedBy === null && confirmationKey === null && completed === null);

  const entries: unknown = JSON.parse(text(values.audit));
  const steps: Status[] = ['requested'];
  if (assigned) steps.push('processing');
  if (status === 'completed' || status === 'rejected') steps.push(status);
  check(Array.isArray(entries) && entries.length === steps.length);
  let previous = created;
  const audit = steps.map((step, i): Action => {
    const action: unknown = entries[i];
    shape(action, step === 'rejected' ? 'status actorId at reason' : 'status actorId at');
    const actorId = text(action.actorId), at = text(action.at), instant = utcInstant(at);
    check(action.status === step && instant >= previous);
    if (step === 'requested') check(actorId === requestedBy && utcInstant(recipient.providedAt) <= instant);
    else if (assigned) check(actorId === assignedTo);
    if (step === 'completed') check(completed !== null && completed <= instant);
    previous = instant;
    return step === 'rejected' ? { status: step, actorId, at, reason: text(action.reason) } : { status: step, actorId, at };
  });
  const rejection = status === 'rejected' ? audit.at(-1) : null;
  return { ...base, table: 'public.payout', projectId: text(values.product_id), currency, status, amountMinor,
    requestedBy, idempotencyKey: text(values.idempotency_key), recipient, audit, completedAt, assignedTo,
    executionNamespace, executionMethod, provider, confirmedBy, confirmationKey, externalReference,
    rejectedBy: rejection?.actorId ?? null, reason: rejection?.reason ?? null };
}

export function financeRows(records: readonly SourceRecord[], utc: (record: SourceRecord, column: string) => string): FinanceBatch['rows'] {
  return records.map((record): RewardRow | PayoutRow => {
    const { id, table, values: v } = record;
    check(text(id) === v.id && !record.absent.length);
    const field = (column: string) => v[column] === null ? null : text(v[column]);
    const date = (column: string) => field(column) === null ? null : utc(record, column);
    const base = { id, participantId: text(v.participant_id), createdAt: utc(record, 'created_at'), updatedAt: utc(record, 'updated_at') };
    check(utcInstant(base.createdAt) <= utcInstant(base.updatedAt));
    if (table === 'public.payout') return payoutRow(v, base, date('completed_at'));
    check(table === 'public.reward');
    const type = text(v.reward_type), currency = field('currency'), initialStatus = text(v.status);
    const amountMinor = rewardMinor(field('amount'));
    check(['pending_disbursal', 'approved', 'rejected', 'disbursed'].includes(initialStatus));
    check(type !== 'cash' || amountMinor !== null);
    if (currency === null) check(amountMinor === null);
    else checkCurrency(currency);
    return { ...base, table, programId: text(v.program_id), eventId: field('event_id'), ruleId: field('reward_rule_id'),
      type, currency, initialStatus, amountMinor, metadata: field('metadata'), disbursedAt: date('disbursed_at') };
  });
}

function proofFor(proofs: Proofs, id: string, expected: Fields) {
  const proof = proofs.get(id);
  check(proof && isDeepStrictEqual(proof, { id, evidence: proof.evidence, ...expected }));
  return text(proof.evidence);
}

// The caller owns one transaction across all bounded pages. Insert facts only:
// no settlement commands, no inferred recipients, no decisions or task queues.
export async function importFinance(tx: Transaction, batch: FinanceBatch): Promise<Counts> {
  const { inventory, rows, mapping: map } = batch;
  check(inventory.stage === 'F' && !inventory.blockers.length && inventory.timeBasis === map.timeBasis &&
    inventory.source.schema === map.sourceCatalog && inventory.source.checkpoint === map.checkpoint &&
    inventory.source.counts['public.payout'] === String(map.payouts.size));
  // The admission runner must also parse operator inputs on hosts where the
  // application dependencies are not installed or approved for execution.
  const { partnerSchema: p, settlementSchema: s } = await import('@refref/coredb');
  const { inArray, sql } = await import('drizzle-orm');
  const ids = new Set<string>();
  for (const row of rows) if (row.table === 'public.reward') ids.add(row.programId);
  const programs = ids.size ? await tx.select({ id: p.program.id, project: p.program.projectId }).from(p.program)
    .where(inArray(p.program.id, [...ids])) : [];
  const projects = new Map(programs.map(g => [g.id, g.project]));
  const counts: Counts = {};
  const cutoff = utcInstant(map.cutoverAt);
  const instant = (value: string) => {
    check(utcInstant(value) <= cutoff);
    return sql`${value}::timestamptz`;
  };
  for (const row of rows) {
    const { id, table, participantId, currency } = row;
    const projectId = row.table === 'public.reward' ? projects.get(row.programId) : row.projectId;
    check(projectId);
    const account = { projectId, participantId, currency, amountMinor: row.amountMinor?.toString() ?? null };
    const stamps = { createdAt: instant(row.createdAt), updatedAt: instant(row.updatedAt) };
    const detail: Fields = { archiveRef: map.archiveRef, targetId: id, projectId };
    if (row.table === 'public.reward') {
      const { table: _, ...reward } = row;
      if (!row.eventId || !row.ruleId) detail.manualEvidence = proofFor(map.manual, id, { ...account, programId: row.programId });
      else check(!map.manual.has(id));
      await tx.insert(p.commission).values({ ...reward, ...stamps, projectId,
        disbursedAt: row.disbursedAt === null ? null : instant(row.disbursedAt), metadata: sql`${row.metadata}::jsonb` });
    } else {
      const { table: _, audit, ...payout } = row;
      const { status, assignedTo, executionNamespace, externalReference } = payout;
      const importEvidence = proofFor(map.payouts, id, { ...account, status, assignedTo, executionNamespace, externalReference,
        outcome: status === 'completed' ? 'paid-no-refund' : 'unexecuted' });
      await tx.insert(s.payout).values({ ...payout, ...stamps, importEvidence,
        completedAt: row.completedAt === null ? null : instant(row.completedAt),
        paymentAndNoRefundVerified: status === 'completed' ? true : null,
        transferNotExecutedVerified: status === 'rejected' ? true : null });
      await tx.insert(s.payoutAction).values(audit.map((evidence, i) => ({
        projectId, participantId, payoutId: id, currency: row.currency, sequence: i + 1, evidence,
        actorId: evidence.actorId, status: evidence.status, createdAt: instant(evidence.at),
      })));
    }
    await batch.record(tx, { sourceTable: table, sourceId: id, disposition: 'imported', detail });
    counts[table] = (counts[table] ?? 0) + 1;
  }
  return counts;
}

// Independent, read-only SQL projections. Compare in deterministic C order,
// keeping at most one cursor page per side, not a process-wide register of IDs.
async function compare(left: AsyncIterable<readonly Fields[]>, right: AsyncIterable<readonly Fields[]>, inspect?: (row: Fields) => Fields | void) {
  const target = right[Symbol.asyncIterator]();
  try {
    for await (const source of left) {
      const page = await target.next();
      check(!page.done && page.value.length === source.length);
      for (const [i, row] of source.entries()) {
        check(isDeepStrictEqual(inspect?.(row) ?? row, page.value[i]));
      }
    }
    check((await target.next()).done);
  } finally { await target.return?.(); }
}

export async function auditMoney(src: Tx, dst: Tx, finance: FinanceMapping): Promise<void> {
  for (const tx of [src, dst]) {
    const [mode] = await tx`SELECT current_setting('transaction_read_only')='on' AND
      current_setting('transaction_isolation')='repeatable read' AS allowed`;
    check(mode?.allowed);
  }
  const zone = finance.timeBasis;
  let manual = 0;
  await compare(src`SELECT w.id, g.product_id AS project, w.participant_id, w.program_id, w.reward_rule_id AS rule_id, w.event_id,
      w.reward_type AS type, w.currency, w.status, trim_scale(w.amount*100)::text AS minor, w.metadata::text AS metadata,
      extract(epoch FROM w.created_at AT TIME ZONE ${zone}) AS created, extract(epoch FROM w.updated_at AT TIME ZONE ${zone}) AS updated,
      extract(epoch FROM w.disbursed_at AT TIME ZONE ${zone}) AS disbursed,
      count(*) OVER bucket AS n, trim_scale(sum(w.amount) OVER bucket * 100)::text AS total
    FROM public.reward w JOIN public.program g ON g.id=w.program_id
    WINDOW bucket AS (PARTITION BY g.product_id,w.participant_id,w.currency,w.reward_type,w.status)
    ORDER BY w.id COLLATE "C"`.cursor(256),
  dst`SELECT c.id, c.project_id AS project, c.participant_id, c.program_id, c.rule_id, c.event_id, c.type, c.currency,
      n.status, n.net_minor::text AS minor, c.metadata::text AS metadata, extract(epoch FROM c.created_at) AS created,
      extract(epoch FROM c.updated_at) AS updated, extract(epoch FROM n.disbursed_at) AS disbursed,
      count(*) OVER bucket AS n, (sum(n.net_minor) OVER bucket)::text AS total
    FROM partner.commission c JOIN partner.commission_net n ON n.project_id=c.project_id AND n.id=c.id
    WHERE n.adjusted_minor=0 AND c.initial_status=n.status AND n.disbursed_at IS NOT DISTINCT FROM c.disbursed_at
    WINDOW bucket AS (PARTITION BY c.project_id,c.participant_id,c.currency,c.type,n.status)
    ORDER BY c.id COLLATE "C"`.cursor(256), row => {
    if (row.event_id === null || row.rule_id === null) {
      proofFor(finance.manual, text(row.id), { projectId: row.project, programId: row.program_id,
        participantId: row.participant_id, currency: row.currency, amountMinor: row.minor });
      manual++;
    }
  });
  check(manual === finance.manual.size);
  const [clean] = await dst`SELECT NOT EXISTS (SELECT FROM partner.commission_decision) AND NOT EXISTS (SELECT FROM partner.commission_delta)
    AND NOT EXISTS (SELECT FROM partner.adjustment) AND NOT EXISTS (
      SELECT FROM partner.commission c JOIN partner.event e ON e.id=c.event_id LEFT JOIN partner.referral r ON r.id=e.referral_id
      WHERE c.rule_id IS NOT NULL AND c.participant_id IS DISTINCT FROM e.participant_id AND c.participant_id IS DISTINCT FROM r.referrer_id
    ) AS ok`;
  check(clean?.ok);
  await auditPayouts(src, dst, finance);
  await auditBalances(src, dst);
  await auditOrders(src, dst, finance);
}

async function auditPayouts(src: Tx, dst: Tx, finance: FinanceMapping) {
  await compare(src`SELECT product_id AS project_id,id AS participant_id,payout_recipient::text AS recipient FROM public.participant
      WHERE payout_recipient IS NOT NULL ORDER BY product_id COLLATE "C",id COLLATE "C"`.cursor(256),
    dst`SELECT project_id,participant_id,recipient::text AS recipient FROM partner.payout_recipient
      ORDER BY project_id COLLATE "C",participant_id COLLATE "C"`.cursor(256));
  let payouts = 0;
  await compare(src`SELECT id,product_id AS project,participant_id,currency,amount_minor::text AS minor,status,idempotency_key,
      requested_by,assigned_to,confirmed_by,recipient::text AS recipient,execution_method,provider,execution_namespace,
      external_reference,confirmation_key,extract(epoch FROM completed_at) AS completed,
      extract(epoch FROM created_at AT TIME ZONE ${finance.timeBasis}) AS created,
      extract(epoch FROM updated_at AT TIME ZONE ${finance.timeBasis}) AS updated,audit::text AS audit,
      count(*) OVER bucket AS n,(sum(amount_minor) OVER bucket)::text AS total
    FROM public.payout WINDOW bucket AS (PARTITION BY product_id,participant_id,currency,status) ORDER BY id COLLATE "C"`.cursor(256),
  dst`SELECT b.id,project_id AS project,participant_id,currency,amount_minor::text AS minor,status,idempotency_key,
      requested_by,assigned_to,confirmed_by,recipient::text AS recipient,execution_method,provider,execution_namespace,
      external_reference,confirmation_key,extract(epoch FROM completed_at) AS completed,
      extract(epoch FROM created_at) AS created,extract(epoch FROM updated_at) AS updated,audit::text AS audit,
      count(*) OVER bucket AS n,(sum(amount_minor) OVER bucket)::text AS total,import_evidence
    FROM partner.payout b CROSS JOIN LATERAL (
      SELECT jsonb_agg(a.evidence ORDER BY a.sequence) AS audit,
        bool_and(a.actor_id=a.evidence->>'actorId' AND a.status=a.evidence->>'status' AND a.created_at=(a.evidence->>'at')::timestamptz
          AND (a.status<>'rejected' OR (a.actor_id=b.rejected_by AND a.evidence->>'reason'=b.reason))) AS valid
      FROM partner.payout_action a WHERE a.project_id=b.project_id AND a.payout_id=b.id
    ) actions WHERE actions.valid AND (status<>'completed' OR payment_and_no_refund_verified)
      AND (status<>'rejected' OR transfer_not_executed_verified)
    WINDOW bucket AS (PARTITION BY project_id,participant_id,currency,status) ORDER BY b.id COLLATE "C"`.cursor(256), row => {
    const evidence = proofFor(finance.payouts, text(row.id), { projectId: row.project, participantId: row.participant_id,
      currency: row.currency, amountMinor: row.minor, status: row.status, assignedTo: row.assigned_to,
      executionNamespace: row.execution_namespace, externalReference: row.external_reference,
      outcome: row.status === 'completed' ? 'paid-no-refund' : 'unexecuted' });
    payouts++;
    return { ...row, import_evidence: evidence };
  });
  check(payouts === finance.payouts.size);
}

async function auditBalances(src: Tx, dst: Tx) {
  await compare(src`WITH ledger AS (
      SELECT g.product_id AS project, r.participant_id, r.currency,
        CASE WHEN r.status='approved' AND r.disbursed_at IS NULL THEN r.amount*100 ELSE 0 END AS earned,
        0 AS held, 0 AS paid FROM public.reward r JOIN public.program g ON g.id=r.program_id WHERE r.reward_type='cash'
      UNION ALL SELECT product_id,participant_id,currency,0,
        CASE WHEN status IN ('requested','processing') THEN amount_minor ELSE 0 END,
        CASE WHEN status='completed' THEN amount_minor ELSE 0 END FROM public.payout
    ) SELECT project,participant_id,currency,trim_scale(sum(earned))::text AS eligible,sum(held)::text AS reserved,
        sum(paid)::text AS completed,trim_scale(sum(earned)-sum(held)-sum(paid))::text AS available
      FROM ledger GROUP BY project,participant_id,currency ORDER BY project COLLATE "C",participant_id COLLATE "C",currency COLLATE "C"`.cursor(256),
  dst`WITH accounts AS (
      SELECT project_id,participant_id,currency FROM partner.commission WHERE type='cash'
      UNION SELECT project_id,participant_id,currency FROM partner.payout
    ) SELECT project_id AS project, participant_id,currency,w.eligible_minor::text AS eligible,w.reserved_minor::text AS reserved,
        w.completed_minor::text AS completed,w.available_minor::text AS available
      FROM accounts CROSS JOIN LATERAL partner.wallet_state(project_id,participant_id,currency) w
      ORDER BY project_id COLLATE "C",participant_id COLLATE "C",currency COLLATE "C"`.cursor(256));
}

async function auditOrders(src: Tx, dst: Tx, finance: FinanceMapping) {
  // Gross is one row per order. The independent F side aggregates commissions
  // first; the target side uses the payment root and its own net projection.
  await compare(src`WITH paid AS (
      SELECT e.id,e.product_id AS project,r.refcode_id AS code,r.referrer_id AS owner,(e.occurred_at AT TIME ZONE 'UTC')::date AS day,
        e.metadata->>'currency' AS currency,(e.metadata->>'orderAmountMinor')::numeric AS gross
      FROM public.event e JOIN public.event_definition d ON d.id=e.event_definition_id AND d.type='purchase'
        JOIN public.referral r ON r.id=e.referral_id
      WHERE e.status='processed' AND e.metadata->>'schemaVersion'='2' AND e.metadata->>'source'='api'
    ), amounts AS (
      SELECT p.id,sum(w.amount)*100 AS commission FROM paid p JOIN public.reward w ON w.event_id=p.id
        AND w.currency=p.currency AND w.participant_id=p.owner AND w.reward_type='cash' GROUP BY p.id
    ) SELECT project,code,day::text AS day,currency,count(*) AS n,sum(gross)::text AS gross,
        trim_scale(coalesce(sum(commission),0))::text AS commission FROM paid LEFT JOIN amounts USING(id)
      GROUP BY project,code,day,currency ORDER BY project COLLATE "C",code COLLATE "C",day,currency COLLATE "C"`.cursor(256),
  dst`SELECT e.project_id AS project,e.code_id AS code,(e.occurred_at AT TIME ZONE 'UTC')::date::text AS day,b.currency,
      count(*) AS n,sum(b.paid_minor)::text AS gross,coalesce(sum(x.net),0)::text AS commission
    FROM partner.event e JOIN partner.purchase b ON b.project_id=e.project_id AND b.event_id=e.id AND b.mode=e.mode
      JOIN partner.code c ON c.project_id=e.project_id AND c.id=e.code_id
      CROSS JOIN LATERAL (SELECT sum(n.net_minor) AS net FROM partner.commission_net n WHERE n.project_id=e.project_id AND n.event_id=e.id
        AND n.currency=b.currency AND n.participant_id=c.participant_id AND n.type='cash') x
    WHERE e.mode='frozen' AND e.transport='api' AND e.outcome='processed'
    GROUP BY e.project_id,e.code_id,3,b.currency ORDER BY e.project_id COLLATE "C",e.code_id COLLATE "C",3,b.currency COLLATE "C"`.cursor(256));

  // As for importFinance, do not load application modules for standalone admission checks.
  const { purchaseEventMetadataV2Schema, minorPurchaseResponseSchema, frozenCommissionMinor } = await import('@refref/api-contracts/v1');
  let replies = 0;
  // A frozen retry also checks the generated award metadata. Compare the
  // replayable F credits to the entire target ledger, not just the ACK totals.
  await compare(src`SELECT e.id,e.product_id AS project,e.program_id,e.participant_id,e.business_key AS order_id,e.referral_id,
      r.refcode_id AS code,r.referrer_id,r.external_id,e.metadata,
      coalesce((SELECT jsonb_agg(jsonb_build_array(w.id,w.reward_rule_id,w.participant_id,w.reward_type,w.currency,trim_scale(w.amount*100)::text)
        ORDER BY w.id COLLATE "C") FROM (SELECT * FROM public.reward WHERE event_id=e.id LIMIT 33) w
        WHERE w.metadata=jsonb_build_object('schemaVersion',1,'notes','Generated from '||d.name||' event')),'[]') AS rewards
    FROM public.event e JOIN public.event_definition d ON d.id=e.event_definition_id LEFT JOIN public.referral r ON r.id=e.referral_id
    WHERE e.metadata->>'schemaVersion'='2' ORDER BY e.id COLLATE "C"`.cursor(256),
  dst`SELECT e.id,e.project_id AS project,e.program_id,b.buyer_id AS participant_id,b.external_resource_id AS order_id,e.referral_id,
      e.code_id AS code,r.referrer_id,r.external_id,e.metadata,
      coalesce((SELECT jsonb_agg(jsonb_build_array(c.id,c.rule_id,c.participant_id,c.type,c.currency,c.amount_minor::text)
        ORDER BY c.id COLLATE "C") FROM (SELECT * FROM partner.commission WHERE project_id=e.project_id AND event_id=e.id LIMIT 33) c),'[]') AS rewards
    FROM partner.event e JOIN partner.purchase b ON b.event_id=e.id AND b.project_id=e.project_id
      JOIN partner.referral r ON r.id=e.referral_id
    WHERE e.mode='frozen' AND e.outcome='processed' AND e.transport='api' AND e.profile='partner'
    ORDER BY e.id COLLATE "C"`.cursor(256), row => {
    const proof = finance.acknowledgements.get(text(row.id));
    const receipt = minorPurchaseResponseSchema.safeParse(proof?.ack);
    const payment = purchaseEventMetadataV2Schema.safeParse(row.metadata);
    check(receipt.success && payment.success);
    const ack = receipt.data, snapshot = payment.data.referralSnapshot;
    // duplicate belongs to the observed H delivery, not to the underlying fact.
    check(ack.message === 'Purchase tracked successfully.' && ack.eventId === row.id && ack.orderId === row.order_id &&
      ack.productId === row.project && ack.programId === row.program_id && ack.codeId === row.code &&
      ack.participantId === row.participant_id && ack.customerExternalId === row.external_id && ack.referralId === row.referral_id &&
      ack.referrerParticipantId === row.referrer_id && ack.participantId !== ack.referrerParticipantId);
    const rules = snapshot.commission.rules;
    check(Array.isArray(row.rewards) && row.rewards.length === rules.length && ack.rewards.length === rules.length && ack.rewardIds.length === rules.length);
    const ids = new Set(ack.rewardIds);
    for (const { ruleId, config } of rules) {
      const reward = ack.rewards.find(item => item.ruleId === ruleId);
      check(reward && ids.delete(reward.id) && isDeepStrictEqual(reward.config, config) &&
        reward.participantId === row.referrer_id && reward.currency === payment.data.currency &&
        reward.amountMinor === frozenCommissionMinor(snapshot, config) && row.rewards.some(relation =>
          isDeepStrictEqual(relation, [reward.id, ruleId, reward.participantId, reward.type, reward.currency, String(reward.amountMinor)])));
    }
    replies++;
  });
  check(replies === finance.acknowledgements.size);
}
