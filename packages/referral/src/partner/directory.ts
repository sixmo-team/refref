import { directoryContracts as contracts } from "@refref/api-contracts/apps/v1";
import { partnerInstalled, partnerSchema as p, schema, settlementSchema as s, verifiedPerson } from "@refref/coredb";
import { eventTypes } from "@refref/types";
import { and, asc, count, desc, eq, exists, getTableColumns, gte, inArray, isNull, lt, or, sql,
  type SQL, type SQLWrapper } from "drizzle-orm";
import type { z } from "zod";
import { fulfillmentStatusSql, rewardLedger } from "../ledger.js";
import { fail, operation, type Principal, type Transaction } from "../service.js";
import { project } from "./admission.js";
import { requirePartnerScope } from "./scope.js";
import { serverNow } from "../programs.js";
import { changePercent, performanceWindow } from "./performance-window.js";

// Count and page, and the separate sections of a detail, must see the same rows.
function read<S extends z.ZodType<{ projectId: string }>, A>(
  request: S, work: (tx: Transaction, input: z.output<S>) => Promise<A>, partner = false,
) {
  return (principal: Principal, input: unknown) => operation(request, principal, input, async (tx, body) => {
    if (principal.kind !== "user") fail("forbidden", "Merchant session required.");
    const m = schema.workspaceMember;
    const [member] = await tx.select({ id: m.id }).from(m).where(and(
      eq(m.workspaceId, principal.workspaceId), eq(m.userId, principal.id), inArray(m.role, ["owner", "admin", "member"])));
    if (!member || !await verifiedPerson(tx, principal.id)) fail("forbidden", "Merchant session required.");
    if (partner && !await partnerInstalled(tx)) fail("not_found", "Partner history is unavailable.");
    return work(tx, body);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

// Keep user-supplied '%' and '_' literal. Only values, never SQL identifiers,
// come from the request. The transport already decoded numeric GET parameters.
const contains = (column: SQLWrapper, value?: string) => value === undefined ? undefined :
  sql`strpos(lower(${column}), lower(${value})) > 0`;
const exact = (column: SQLWrapper, value?: string) => value === undefined ? undefined : sql`${column} = ${value}`;
const pageNumbers = { page: contracts["customers.directory"].request.shape.page,
  pageSize: contracts["customers.directory"].request.shape.pageSize };
const { participant: person, event: nativeEvent, earnedReward: earned } = schema;
const { event, eventDefinition: definition, program, referral, code, link } = p;
const { commissionNet: net } = s;
const personFields = { participantName: person.name, participantEmail: person.email, participantExternalId: person.externalId };

async function paginate<T>(tx: Transaction, source: SQLWrapper,
  input: { page: number; pageSize: number; direction: "asc" | "desc" }, field: SQLWrapper, id: SQLWrapper,
  select: (order: SQL[], limit: number, offset: number) => Promise<T[]>) {
  const [result] = await tx.execute<{ total: string }>(sql`select count(*)::text as total from (${source}) matches`);
  const total = Number(result!.total);
  const offset = (input.page - 1) * input.pageSize;
  const order = [sql`${input.direction === "asc" ? asc(field) : desc(field)} nulls last`, asc(id)];
  return { rows: offset >= total ? [] : await select(order, input.pageSize, offset), total };
}

export const customersDirectory = read(contracts["customers.directory"].request.extend(project), async (tx, input) => {
  const { projectId, name, email, externalId, kind, createdAt, sort } = input;
  const start = createdAt && new Date(`${createdAt}T00:00:00Z`);
  const { programEnrollment: enrolled, referral: referred } = schema;
  const rows = tx.select({ id: person.id, projectId: person.projectId, kind: person.kind, externalId: person.externalId,
    name: person.name, email: person.email, createdAt: person.createdAt, updatedAt: person.updatedAt,
    isReferrer: exists(tx.select({ id: enrolled.id }).from(enrolled).where(and(
      eq(enrolled.projectId, projectId), eq(enrolled.participantId, person.id)))).mapWith(Boolean),
    isReferee: exists(tx.select({ id: referred.id }).from(referred).where(and(
      eq(referred.projectId, projectId), eq(referred.refereeParticipantId, person.id)))).mapWith(Boolean),
  }).from(person).where(and(eq(person.projectId, projectId), contains(person.name, name), contains(person.email, email),
    contains(person.externalId, externalId), exact(person.kind, kind), start ? and(gte(person.createdAt, start),
      lt(person.createdAt, new Date(start.getTime() + 86_400_000))) : undefined));
  return paginate(tx, rows, input, person[sort], person.id,
    (order, limit, offset) => rows.orderBy(...order).limit(limit).offset(offset));
});

export const eventsDirectory = read(contracts["events.directory"].request.extend(project), async (tx, input) => {
  const { search, projectId, sort } = input;
  const rows = tx.select({ ...getTableColumns(nativeEvent), ...personFields }).from(nativeEvent)
    .leftJoin(person, and(eq(person.projectId, nativeEvent.projectId), eq(person.id, nativeEvent.participantId)))
    .where(and(eq(nativeEvent.projectId, projectId), or(contains(nativeEvent.type, search),
      contains(nativeEvent.processingState, search), contains(nativeEvent.sourceEventId, search), contains(person.email, search))));
  return paginate(tx, rows, input, nativeEvent[sort], nativeEvent.id,
    (order, limit, offset) => rows.orderBy(...order).limit(limit).offset(offset));
});

export const rewardsDirectory = read(contracts["rewards.directory"].request.extend({ ...project, ...pageNumbers }), async (tx, input) => {
  const { projectId, sort, benefitKind, fulfillmentStatus, currency, programId } = input;
  const rows = rewardLedger(tx, projectId, and(contains(earned.benefitKind, benefitKind),
    contains(fulfillmentStatusSql, fulfillmentStatus), contains(earned.currency, currency), exact(earned.programId, programId)));
  const field = sort === "amount" ? earned.amountMinor : sort === "fulfillmentStatus" ? fulfillmentStatusSql : earned[sort];
  return paginate(tx, rows, input, field, earned.id,
    (order, limit, offset) => rows.orderBy(...order).limit(limit).offset(offset));
});

// A projection, not a JSON pass-through: neither customData nor the saved
// calculation/ownership evidence belongs in a merchant event response.
function activityRows(tx: Transaction, projectId: string, filter?: SQL) {
  const purchase = p.purchase;
  return tx.select({ id: event.id, projectId: event.projectId, createdAt: event.createdAt, updatedAt: event.updatedAt,
    ...personFields, participantId: event.participantId, programId: event.programId, programName: program.name,
    referralId: event.referralId, definitionId: event.definitionId, eventType: definition.type, eventName: definition.name,
    mode: event.mode, transport: event.transport, status: event.status, outcome: event.outcome, occurredAt: event.occurredAt,
    profile: event.profile,
    source: sql<string | null>`case when ${event.metadata}->>'source' in ('api','auto') then ${event.metadata}->>'source' end`,
    schemaVersion: sql<number | null>`(${event.metadata}->>'schemaVersion')::int`,
    codeValue: sql<string | null>`case when ${event.mode}='frozen' then ${event.metadata}#>>'{referralSnapshot,attribution,codeValue}' end`,
    orderId: sql<string | null>`coalesce(${event.businessKey}, ${event.metadata}->>'orderId')`,
    orderAmount: sql<string | null>`case when jsonb_typeof(${event.metadata}->'orderAmount')='number' then ${event.metadata}->>'orderAmount' end`,
    orderAmountMinor: sql<bigint | null>`case when ${event.mode}<>'classic' then coalesce(${purchase.paidMinor},
      case when ${event.mode} = 'frozen' then (${event.metadata}->>'orderAmountMinor')::bigint
           when ${event.mode} = 'offer' then (${event.metadata}->>'paidMinor')::bigint end) end`.mapWith(purchase.paidMinor),
    currency: sql<string | null>`coalesce(${purchase.currency}, ${event.metadata}->>'currency',
      case when ${event.metadata}#>>'{customData,currency}' ~ '^[A-Z]{3}$' then ${event.metadata}#>>'{customData,currency}' end)`,
  }).from(event).innerJoin(definition, eq(definition.id, event.definitionId))
    .leftJoin(program, and(eq(program.projectId, event.projectId), eq(program.id, event.programId)))
    .leftJoin(person, and(eq(person.projectId, event.projectId), eq(person.id, event.participantId)))
    .leftJoin(purchase, and(eq(purchase.projectId, event.projectId), eq(purchase.eventId, event.id)))
    .where(and(eq(event.projectId, projectId), filter));
}

export const partnerActivity = read(contracts["partner.activity"].request.extend(project), async (tx, input) => {
  const { projectId, eventName, eventType, programName, participantEmail, status, referralId, programId, definitionId, sort } = input;
  const rows = activityRows(tx, projectId, and(contains(definition.name, eventName), contains(definition.type, eventType),
    contains(program.name, programName), contains(person.email, participantEmail), exact(event.status, status),
    exact(event.referralId, referralId), exact(event.programId, programId), exact(event.definitionId, definitionId)));
  const page = await paginate(tx, rows, input, sort === "eventType" ? definition.type : event[sort], event.id,
    (order, limit, offset) => rows.orderBy(...order).limit(limit).offset(offset));
  const [policy] = await tx.select({ ids: p.projectPolicy.customDefinitionIds }).from(p.projectPolicy)
    .where(eq(p.projectPolicy.projectId, projectId));
  const custom = policy?.ids.length ? await tx.select({ type: definition.type }).from(definition)
    .where(inArray(definition.id, policy.ids)).orderBy(definition.type) : [];
  return { ...page, definitions: policy ? [...new Set([...eventTypes, ...custom.map(row => row.type)])] : [] };
}, true);

export const partnerEvent = read(contracts["partner.event"].request.extend(project), async (tx, { projectId, id }) => {
  const [row] = await activityRows(tx, projectId, eq(event.id, id));
  if (!row) fail("not_found", "Partner event not found.");
  const h = p.eventStatusHistory;
  const history = await tx.select({ actorId: h.actorId, changedAt: h.changedAt, fromStatus: h.fromStatus,
    toStatus: h.toStatus, reason: h.reason }).from(h).where(and(eq(h.projectId, projectId), eq(h.eventId, id))).orderBy(desc(h.revision));
  const rewards = await tx.select({ id: p.commission.id }).from(p.commission)
    .where(and(eq(p.commission.projectId, projectId), eq(p.commission.eventId, id))).orderBy(p.commission.id);
  return { ...row, history, rewardIds: rewards.map(reward => reward.id) };
}, true);

function commissionRows(tx: Transaction, projectId: string, filter?: SQL, detail = false) {
  const { rule, commission } = p;
  return tx.select({ id: net.id, projectId: net.projectId, createdAt: net.createdAt, updatedAt: commission.updatedAt,
    participantId: net.participantId, ...personFields, programId: net.programId, programName: program.name,
    ruleId: net.ruleId, ruleName: rule.name, eventId: net.eventId, eventType: definition.type, rewardType: net.type,
    amountMinor: net.originalMinor, adjustedMinor: net.adjustedMinor, netMinor: net.netMinor, currency: net.currency,
    status: net.status, disbursedAt: net.disbursedAt, payoutManaged: net.payoutManaged,
    ...(detail && { metadata: commission.metadata }),
    legacyDelivery: sql<boolean>`coalesce(${event.mode}='classic' and ${event.outcome}='processed'
      and ${net.type} in ('cash', 'discount'), false)`,
  }).from(net).innerJoin(commission, and(eq(commission.projectId, net.projectId), eq(commission.id, net.id)))
    .innerJoin(program, and(eq(program.projectId, net.projectId), eq(program.id, net.programId)))
    .innerJoin(person, and(eq(person.projectId, net.projectId), eq(person.id, net.participantId)))
    .leftJoin(rule, and(eq(rule.projectId, net.projectId), eq(rule.programId, net.programId), eq(rule.id, net.ruleId)))
    .leftJoin(event, and(eq(event.projectId, net.projectId), eq(event.programId, net.programId), eq(event.id, net.eventId)))
    .leftJoin(definition, eq(definition.id, event.definitionId)).where(and(eq(net.projectId, projectId), filter));
}

export const partnerRewards = read(contracts["partner.rewards"].request.extend({ ...project, ...pageNumbers }), async (tx, input) => {
  const { projectId, sort, currency, rewardType, status, eventId, programId, participantId, group } = input;
  const match = group ? exact : contains;
  const rows = commissionRows(tx, projectId, and(exact(net.programId, programId), exact(net.participantId, participantId),
    exact(net.eventId, eventId), match(net.type, rewardType), match(net.status, status),
    group === "noCurrency" ? isNull(net.currency) : match(net.currency, currency)));
  const field = sort === "rewardType" ? net.type : sort === "amount" ? net.originalMinor : net[sort];
  return paginate(tx, rows, input, field, net.id,
    (order, limit, offset) => rows.orderBy(...order).limit(limit).offset(offset));
}, true);

export const partnerReward = read(contracts["partner.reward"].request.extend(project), async (tx, { projectId, id }) => {
  const [row] = await commissionRows(tx, projectId, eq(net.id, id), true);
  if (!row) fail("not_found", "Partner reward not found.");
  // Project the issued coupon, never arbitrary imported notes or a newly calculated expiry.
  const metadata = row.rewardType === "discount"
    ? contracts["partner.reward"].response.shape.metadata.safeParse(row.metadata).data : undefined;
  return { ...row, metadata };
}, true);

export const partnerCustomer = read(contracts["partner.customer"].request.extend(project), async (tx, { projectId, id }) => {
  const [customer] = await tx.select({ id: person.id }).from(person).where(and(eq(person.projectId, projectId), eq(person.id, id)));
  if (!customer) fail("not_found", "Customer not found.");
  const outgoing = and(eq(referral.projectId, projectId), eq(referral.referrerId, id));
  const owns = and(eq(code.projectId, projectId), eq(code.participantId, id));
  const referralCount = await tx.$count(referral, outgoing);
  const eventsCount = await tx.$count(event, and(eq(event.projectId, projectId), eq(event.participantId, id)));
  const recentReferrals = await tx.select({ id: referral.id, name: referral.name, email: referral.email, externalId: referral.externalId,
    createdAt: referral.createdAt, programId: referral.programId })
    .from(referral).where(outgoing).orderBy(desc(referral.createdAt), referral.id).limit(5);
  const codes = await tx.select({ codeId: code.id, programId: code.programId, code: code.code, isActive: code.isActive })
    .from(code).where(owns).orderBy(desc(code.createdAt), code.id);
  const links = await tx.select({ codeId: link.codeId, productSlug: link.productSlug, slug: link.slug }).from(link)
    .innerJoin(code, and(eq(code.projectId, link.projectId), eq(code.id, link.codeId))).where(owns).orderBy(link.id);
  return { referralCount, eventsCount, recentReferrals, codes, links };
}, true);

const day = 86_400_000;

// The calendar window controls only the series. All-time totals and top five
// use every referral once, irrespective of how many commissions it generated.
export const partnerPerformance = read(contracts["partner.performance"].request.extend({
  ...project, days: contracts["partner.performance"].request.shape.days.unwrap().out.optional(),
}), async (tx, input) => {
  const { projectId, programId } = input;
  if (programId !== undefined) await requirePartnerScope(tx, projectId, programId);
  else if (!await tx.$count(p.projectPolicy, eq(p.projectPolicy.projectId, projectId)))
    fail("not_found", "Partner history is unavailable.");
  const now = (await serverNow(tx)).getTime();
  const window = performanceWindow(input, now);
  if (!window) fail("invalid", "Choose a single range of 1–365 calendar days.");
  const scope = and(eq(referral.projectId, projectId), exact(referral.programId, programId));
  const people = eq(person.projectId, projectId);
  function totals(created: typeof person.createdAt | typeof referral.createdAt) {
    const period = (days: number) => sql<number>`count(*) filter (where
      ${created} >= ${new Date(now - (days + 30) * day).toISOString()}::timestamptz and
      ${created} < ${new Date(now - days * day).toISOString()}::timestamptz)`.mapWith(Number);
    return { total: count(), recent: period(0), prior: period(30) };
  }
  const [customers] = await tx.select(totals(person.createdAt)).from(person).where(people);
  const [refs] = await tx.select(totals(referral.createdAt)).from(referral).where(scope);
  if (!customers || !refs) throw new Error("Missing performance aggregates.");
  const top = await tx.select({ id: person.id, name: person.name, email: person.email, referralCount: count(referral.id) })
    .from(person).leftJoin(referral, and(scope, eq(referral.referrerId, person.id))).where(people)
    .groupBy(person.id).orderBy(desc(count(referral.id)), asc(person.id)).limit(5);
  const date = sql<string>`to_char(${referral.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const daily = await tx.select({ date, n: count() }).from(referral).where(and(scope,
    gte(referral.createdAt, new Date(window.start)), lt(referral.createdAt, new Date(window.end)))).groupBy(date);
  const counts = new Map(daily.map(row => [row.date, row.n]));
  const series = [];
  for (let ms = window.start; ms < window.end; ms += day) {
    const iso = new Date(ms).toISOString().slice(0, 10);
    series.push({ date: iso, referrals: counts.get(iso) ?? 0 });
  }
  return { participants: customers.total, referrals: refs.total, top, series,
    participantTrend: changePercent(customers.recent, customers.prior), referralTrend: changePercent(refs.recent, refs.prior) };
}, true);
export const partnerBreakdown = read(contracts["partner.breakdown"].request.extend(project), async (tx, { projectId, programId }) => {
  await requirePartnerScope(tx, projectId, programId);
  const scope = eq(event.programId, programId);
  const events = await tx.select({ definitionId: definition.id, eventName: definition.name, eventType: definition.type,
    status: event.status, count: count() }).from(event).innerJoin(definition, eq(definition.id, event.definitionId))
    .where(and(eq(event.projectId, projectId), scope)).groupBy(definition.id, definition.name, definition.type, event.status)
    .orderBy(definition.type, event.status);
  const recentEvents = await activityRows(tx, projectId, scope).orderBy(desc(event.createdAt), event.id).limit(10);
  const rewards = await tx.select({ currency: net.currency, rewardType: net.type, status: net.status, count: count(),
    amountMinor: sql<bigint | null>`case when count(${net.netMinor})=count(*) then sum(${net.netMinor}) end`.mapWith(BigInt),
  }).from(net).where(and(eq(net.projectId, projectId), eq(net.programId, programId)))
    .groupBy(net.currency, net.type, net.status).orderBy(net.currency, net.type, net.status);
  return { events, recentEvents, rewards };
}, true);
