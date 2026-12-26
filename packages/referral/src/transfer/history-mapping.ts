import { isDeepStrictEqual } from 'node:util';
import type { SourceRecord } from './preflight.js';

export const historyTables = ['public.program', 'public.reward_rule', 'public.program_terms', 'public.program_acceptance',
  'public.refcode', 'public.reflink', 'public.referral', 'public.event_definition', 'public.event'] as const;

export function requireHistory(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unresolved transfer history');
}

// Inputs are validated UTC timestamps. F kept the wire fraction in the
// snapshot but persisted occurred_at through a millisecond JS Date.
export function notAfter(left: string, right: string, extraDays = 0) {
  const delta = Math.floor(Date.parse(left) / 1000) - Math.floor(Date.parse(right) / 1000);
  const limit = extraDays * 86400;
  if (delta !== limit) return delta < limit;
  const a = left.split('.')[1]?.slice(0, -1) ?? '';
  const b = right.split('.')[1]?.slice(0, -1) ?? '';
  return a.padEnd(b.length, '0') <= b.padEnd(a.length, '0');
}

type Clock = (record: SourceRecord, field: string) => string;
type Fields = Record<string, unknown>;
function object(value: unknown): Fields {
  requireHistory(value && typeof value === 'object' && !Array.isArray(value));
  return value as Fields;
}

function historyRow(record: SourceRecord, utc: Clock) {
  const { table, values, id } = record;
  requireHistory(id.trim() && values.id === id && !record.absent.length);
  const field = (key: string) => {
    const value = values[key];
    requireHistory(value === null || typeof value === 'string');
    return value;
  };
  const text = (key: string) => {
    const value = field(key);
    requireHistory(value !== null && value.trim());
    return value;
  };
  const date = (key: string) => field(key) === null ? null : utc(record, key);
  const json = (key: string) => {
    const raw = field(key);
    if (raw === null) return null;
    // Never round an integer through JSON.parse on the way to a jsonb journal.
    return object(JSON.parse(raw, (_, value) => {
      requireHistory(!Number.isInteger(value) || Number.isSafeInteger(value));
      return value;
    }));
  };
  const bool = (key: string) => {
    const value = field(key);
    requireHistory(value === null || value === 'true' || value === 'false');
    return value === null ? null : value === 'true';
  };
  const base = { id, createdAt: utc(record, 'created_at'), updatedAt: utc(record, 'updated_at') };
  const period = () => ({ startDate: date('start_date'), endDate: date('end_date') });
  const scope = () => ({ projectId: text('product_id'), programId: text('program_id') });
  switch (table) {
    case 'public.program': return { table, ...base, ...period(), projectId: text('product_id'), templateId: text('program_template_id'),
      name: text('name'), status: text('status'), config: json('config'), rawConfig: field('config') } as const;
    case 'public.reward_rule': {
      const priority = field('priority');
      requireHistory(priority === null || /^-?\d+$/.test(priority) && Number.isSafeInteger(Number(priority)));
      return { table, ...base, programId: text('program_id'), name: text('name'), description: field('description'), type: text('type'),
        config: object(json('config')), rawConfig: text('config'), isActive: bool('is_active'), priority: priority === null ? null : Number(priority) } as const;
    }
    case 'public.program_terms': return { table, ...base, ...scope(), ...period(), body: text('body'), fingerprint: text('terms_fingerprint'),
      publishedBy: text('published_by'), rewardConfig: text('reward_config'), commission: text('commission') } as const;
    case 'public.program_acceptance': return { table, ...base, ...scope(), participantId: text('participant_id'), userId: text('user_id'), termsId: text('terms_id') } as const;
    case 'public.refcode': {
      const code = text('code'), isActive = bool('is_active');
      requireHistory(/^[a-z0-9]{3,32}$/.test(code) && isActive !== null);
      return { table, ...base, ...scope(), participantId: text('participant_id'), code, isActive } as const;
    }
    case 'public.reflink': return { table, ...base, projectId: text('product_id'), codeId: text('refcode_id'), slug: text('slug') } as const;
    case 'public.referral': {
      const codeId = field('refcode_id'), appliedCode = field('applied_code'), programId = field('program_id');
      requireHistory((codeId === null) === (appliedCode === null) && (codeId === null || programId));
      return { table, ...base, projectId: text('product_id'), programId, codeId, appliedCode, referrerId: text('referrer_id'),
        externalId: text('external_id'), name: field('name'), email: field('email') } as const;
    }
    case 'public.event_definition': return { table, ...base, type: text('type'), name: text('name'), description: field('description'), config: field('config') } as const;
    case 'public.event': return { table, ...base, projectId: text('product_id'), programId: field('program_id'), definitionId: text('event_definition_id'),
      referralId: field('referral_id'), participantId: field('participant_id'), occurredAt: date('occurred_at'), status: text('status'),
      businessKey: field('business_key'), metadata: json('metadata'), rawMetadata: field('metadata') } as const;
    default: throw new Error('Unexpected history table');
  }
}
export function historyRows(records: readonly SourceRecord[], utc: Clock) {
  return records.map(record => historyRow(record, utc));
}

// Only a matching, independently approved version can supply a Core digest.
// A historical edition without a review remains readable, never current.
export function historicalEdition(row: { fingerprint: string; rewardConfig: string; commission: string;
  startDate: string | null; endDate: string | null },
  commission: { rules: { ruleId: string; priority: number; config: unknown }[] },
  review?: { digest: string; startDate: string | null; endDate: string | null; rewardConfig: Fields;
    economics: Fields; effectiveRules: Fields[] }) {
  const rewardConfig = object(JSON.parse(row.rewardConfig));
  const sourceEdition = { fingerprint: row.fingerprint, rewardConfig, commission: object(JSON.parse(row.commission)) };
  requireHistory(isDeepStrictEqual(commission, sourceEdition.commission));
  if (!review) return { sourceEdition, fingerprint: row.fingerprint, economics: { rewardConfig, commission },
    effectiveRules: commission.rules.map(({ ruleId, priority, config }) => ({ id: ruleId, type: 'cash', priority, config })) };
  requireHistory(row.startDate === review.startDate && row.endDate === review.endDate &&
    isDeepStrictEqual(rewardConfig, review.rewardConfig) && isDeepStrictEqual(commission, review.economics.commission) &&
    review.effectiveRules.length === commission.rules.length && commission.rules.every(rule =>
      review.effectiveRules.some(r => r.id === rule.ruleId && (r.priority ?? 0) === rule.priority &&
        isDeepStrictEqual(r.config, rule.config))));
  return { sourceEdition, fingerprint: review.digest, economics: review.economics, effectiveRules: review.effectiveRules };
}

export function historicalRule(template: string, origin: string, type: string, config: Fields) {
  const reward = object(config.reward);
  if (reward.unit !== 'percentage') return config;
  const trigger = object(config.trigger);
  requireHistory(origin === 'template' && ['single-sided', 'double-sided'].includes(template) && config.schemaVersion === 1 && (
    type === 'referrer_purchase_reward' && trigger.event === 'purchase' && config.participantType === 'referrer' && reward.type === 'cash' ||
    type === 'referee_signup_discount' && trigger.event === 'signup' && config.participantType === 'referee' && reward.type === 'discount'));
  return { ...config, reward: { ...reward, unit: 'fixed' } };
}

type Event = Extract<ReturnType<typeof historyRow>, { table: 'public.event' }>;
export function eventLineage(row: Event, type: string, firstClaim: string | null) {
  const { metadata, id, participantId } = row;
  const unknown = { transport: 'unknown', profile: 'unknown', outcome: 'unknown' } as const;
  const claimed = firstClaim === id;
  if (metadata?.schemaVersion === 2) {
    const snapshot = object(metadata.referralSnapshot), ref = object(snapshot.attribution);
    requireHistory(type === 'purchase' && row.businessKey && row.businessKey === metadata.orderId && row.occurredAt &&
      row.referralId && participantId && row.programId && ref.productId === row.projectId && ref.programId === row.programId &&
      snapshot.firstPaidOnly === claimed && typeof metadata.currency === 'string' && typeof metadata.orderAmountMinor === 'number' &&
      Number.isSafeInteger(metadata.orderAmountMinor) && metadata.orderAmountMinor > 0);
    return { ...unknown, mode: 'frozen', businessKey: row.businessKey,
      payment: { firstPaidOnly: claimed, currency: metadata.currency, paidMinor: BigInt(metadata.orderAmountMinor) } } as const;
  }
  requireHistory(!claimed && (!metadata || (!('schemaVersion' in metadata) || metadata.schemaVersion === 1) &&
    !('referralSnapshot' in metadata) && !('orderAmountMinor' in metadata)));
  let businessKey = row.businessKey;
  if (type === 'purchase') {
    const order = metadata?.orderId;
    if (order !== undefined) {
      requireHistory(typeof order === 'string' && (businessKey === null || businessKey === order));
      businessKey = order;
    }
    requireHistory(businessKey !== null && businessKey.trim() && businessKey.length <= 200);
  }
  return { ...unknown, mode: 'classic', businessKey,
    payment: type === 'purchase' ? { firstPaidOnly: false, currency: null, paidMinor: null } : null } as const;
}
