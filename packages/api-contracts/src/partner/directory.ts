import { z } from "zod";
import { aggregateInteger } from "../apps/v1/analytics";
import { type AppsV1Contract, byId, consoleBigintSchema as minor, consoleDateSchema as date,
  count, id, nullableText, projectRecord, text } from "../apps/v1/common";
import { event } from "../apps/v1/events";
import { participantContracts, participant } from "../apps/v1/participants";
import { reward } from "../apps/v1/rewards";

const filter = text.trim().min(1).max(500).regex(/^[^\0]+$/).optional();
// ISO 8601 has a year zero; PostgreSQL calendar dates do not.
const calendarDay = z.iso.date().refine(value => !value.startsWith("0000-")).optional();
const direction = z.enum(["asc", "desc"]);
const page = z.int().positive().max(2_147_483_647);
const pageSize = z.int().min(1).max(100);
const jsonPage = { page, pageSize, direction };
const decimal = (schema: z.ZodNumber) => z.codec(text.regex(/^[1-9]\d*$/), schema,
  { decode: value => Number(value), encode: value => String(value) });
const queryPage = { page: decimal(page), pageSize: decimal(pageSize), direction };
const rows = <T extends z.ZodType>(item: T) => z.object({ rows: z.array(item), total: count });
const person = { participantName: nullableText, participantEmail: nullableText, participantExternalId: nullableText };
const activity = z.object({
  ...projectRecord, ...person, participantId: nullableText, programId: nullableText, programName: nullableText,
  referralId: nullableText, definitionId: id, eventType: text, eventName: text, status: text,
  mode: z.enum(["classic", "frozen", "offer"]), transport: z.enum(["api", "web", "unknown"]),
  source: nullableText, profile: z.enum(["direct", "partner", "unknown"]),
  outcome: z.enum(["pending", "processed", "failed", "unknown"]), occurredAt: date.nullable(),
  schemaVersion: z.int().nullable(), orderId: nullableText, orderAmount: nullableText,
  orderAmountMinor: minor.nullable(), currency: nullableText, codeValue: nullableText.optional(),
});
const commission = z.object({
  ...projectRecord, ...person, participantId: id, programId: id, programName: text,
  ruleId: nullableText, ruleName: nullableText, eventId: nullableText, eventType: nullableText,
  rewardType: text, amountMinor: minor.nullable(), adjustedMinor: minor, netMinor: minor.nullable(),
  currency: nullableText, status: text, disbursedAt: date.nullable(), payoutManaged: z.boolean(), legacyDelivery: z.boolean(),
});
const rewardFilters = { currency: filter, programId: id.optional() };
const definition = { definitionId: id, eventName: text, eventType: text, status: text };

export const directoryContracts = {
  "customers.directory": {
    request: z.strictObject({ ...jsonPage, sort: z.enum(["name", "email", "externalId", "createdAt"]),
      name: filter, email: filter, externalId: filter, kind: participant.shape.kind.optional(), createdAt: calendarDay }),
    response: rows(participantContracts["participants.getAll"].response.element),
  },
  "events.directory": {
    request: z.strictObject({ ...jsonPage, sort: z.enum(["type", "processingState", "sourceEventId", "createdAt"]), search: filter }),
    response: rows(event.extend(person)),
  },
  "rewards.directory": {
    request: z.strictObject({ ...queryPage, ...rewardFilters, sort: z.enum(["benefitKind", "amount", "currency", "fulfillmentStatus", "createdAt"]),
      benefitKind: filter, fulfillmentStatus: filter }),
    response: rows(reward),
  },
  "partner.activity": {
    request: z.strictObject({ ...jsonPage, sort: z.enum(["eventType", "status", "createdAt"]),
      eventName: filter, eventType: filter, participantEmail: filter, programName: filter, status: filter,
      referralId: id.optional(), programId: id.optional(), definitionId: id.optional() }),
    response: rows(activity).extend({ definitions: z.array(text) }),
  },
  "partner.event": {
    request: byId,
    response: activity.extend({ rewardIds: z.array(id), history: z.array(z.object({
      actorId: id, changedAt: date, fromStatus: text, toStatus: text, reason: text,
    })) }),
  },
  "partner.rewards": {
    request: z.strictObject({ ...queryPage, ...rewardFilters,
      sort: z.enum(["rewardType", "amount", "currency", "status", "createdAt", "disbursedAt"]),
      rewardType: filter, status: filter, participantId: id.optional(), eventId: id.optional(),
      group: z.enum(["exact", "noCurrency"]).optional() }),
    response: rows(commission),
  },
  "partner.reward": {
    request: byId,
    response: commission.extend({ metadata: z.object({
      couponCode: text.min(1), validUntil: z.iso.date().or(z.iso.datetime({ offset: true })).optional(),
      minPurchaseAmount: z.number().optional(),
    }).optional() }),
  },
  "partner.customer": {
    request: byId,
    response: z.object({ referralCount: count, eventsCount: count,
      recentReferrals: z.array(z.object({ id, name: nullableText, email: nullableText, externalId: text, createdAt: date, programId: nullableText })),
      codes: z.array(z.object({ codeId: id, programId: id, code: text, isActive: z.boolean() })),
      links: z.array(z.object({ codeId: id, productSlug: text, slug: text })) }),
  },
  "partner.performance": {
    request: z.strictObject({ programId: id.optional(), days: decimal(z.int().min(1).max(365)).optional(),
      startDate: calendarDay, endDate: calendarDay }),
    response: z.object({ participants: count, referrals: count, participantTrend: z.number(), referralTrend: z.number(),
      series: z.array(z.object({ date: z.iso.date(), referrals: count })),
      top: z.array(z.object({ id, name: nullableText, email: nullableText, referralCount: count })) }),
  },
  "partner.breakdown": {
    request: z.strictObject({ programId: id }),
    response: z.object({ events: z.array(z.object({ ...definition, count })), recentEvents: z.array(activity),
      rewards: z.array(z.object({ rewardType: text, currency: nullableText, status: text, count,
        amountMinor: aggregateInteger.nullable() })) }),
  },
} satisfies Record<string, AppsV1Contract>;
