import { schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { and, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import {
  createLoyaltyProgram,
  createTenantWorld,
  migratedDatabase,
  type TenantProject,
  type TenantWorld,
} from "../../coredb/test/tenant-world.js";
import {
  catalogOperations,
  noWebhookTransport,
  runCatalogOperation,
} from "../src/catalog.js";
import { getParticipant, listEvents, listReferrals } from "../src/console.js";
import { processRewardBatch } from "../src/earning.js";
import { intakeEvent } from "../src/events.js";
import { diagnoseManagedEvent } from "../src/management.js";
import { processAttributionBatch } from "../src/processing.js";
import { serverNow } from "../src/programs.js";
import { recordReferral } from "../src/recorded-referrals.js";
import type { Principal, ReferralError } from "../src/service.js";
import { createBenefitRule } from "../src/terms.js";
import {
  createWebhookEndpoint,
  listWebhookAttempts,
  listWebhookDeliveries,
  processWebhookBatch,
  resendWebhookDelivery,
} from "../src/webhooks.js";
import { accepted, later, processed } from "./tenant-facts.js";

let closeDatabase: (() => Promise<void>) | undefined;
let db: DBType;
let world: TenantWorld;
beforeAll(async () => {
  const cluster = await startPostgres();
  closeDatabase = cluster.close;
  const client = await migratedDatabase(cluster, "long_history");
  db = drizzle(client, { schema });
  world = await createTenantWorld(client);
}, 60_000);
afterAll(async () => {
  await closeDatabase?.();
});

const backend = ({ workspaceId, projectId }: TenantProject): Principal => ({
  workspaceId,
  kind: "api_key",
  id: "history-reader",
  projectIds: [projectId],
  environment: "live",
});
const individual = (externalId: string) => ({ kind: "individual", externalId });
const refer = (p: TenantProject, externalId: string) =>
  accepted(db, recordReferral(backend(p), {
    projectId: p.projectId,
    programId: p.programId,
    refCode: p.refCode,
    referee: individual(externalId),
  }));
const failure = <A>(operation: Effect.Effect<A, ReferralError, Database>) =>
  Effect.runPromise(
    operation.pipe(Effect.flip, Effect.provideService(Database, db)),
  );
function catalog(name: string, principal: Principal, input: unknown) {
  const op = catalogOperations.find((entry) => entry.name === name);
  if (!op) throw new Error(`Unknown operation ${name}`);
  return runCatalogOperation(op, principal, input, {
    webhookTransport: noWebhookTransport,
  });
}
const sizes = [0, 1, 99, 100, 101, 201];

// Include the empty continuation after an exact multiple. The first call is
// deliberately the original request, without any cursor.
async function readAll<Row extends { id: string }>(
  count: number,
  read: (cursor: { beforeId?: string }) => Promise<Row[]>,
) {
  const rows: Row[] = [];
  for (let offset = 0; offset <= count; offset += 100) {
    const page = await read(offset ? { beforeId: rows.at(-1)!.id } : {});
    expect(page).toHaveLength(Math.min(100, count - offset));
    rows.push(...page);
  }
  return rows;
}

it("lastRecordReachable: diagnoses the only earned evaluation after 100 tied decisions", async () => {
  const p = world.p1;
  const principal = backend(p);
  const { projectId } = p;
  const member = await refer(p, "reviewer");
  const loyalty = await createLoyaltyProgram(db, projectId, [member.refereeParticipantId]);
  const addRule = (subject: boolean) => accepted(db, createBenefitRule(principal, {
    projectId,
    programId: subject ? loyalty : p.programId,
    eventType: "custom_review",
    beneficiaryRole: subject ? "subject" : "referrer",
    purpose: subject ? "primary" : "bonus",
    name: subject ? "Review credit" : "Inactive referral bonus",
    terms: {
      enabled: subject,
      benefitKind: "credit",
      calculation: "fixed",
      fixedAmountMinor: "37",
      currency: "USD",
      currencyExponent: 2,
      durationMode: "lifetime",
      changeNote: "Launch",
    },
  }));
  await addRule(true);
  let rules = 1;
  let otherEventCursor: string | undefined;
  for (const count of sizes) {
    while (rules < count) {
      await addRule(false);
      rules++;
    }
    const { eventId } = await accepted(db, intakeEvent(principal, {
      projectId,
      type: "custom_review",
      sourceEventId: `reviews-${count}`,
      participant: individual(count ? "reviewer" : "not-enrolled"),
      occurredAt: (await serverNow(db)).toISOString(),
    }));
    const input = { projectId, eventId };
    // The subject earns before attribution. Every referral evaluation then
    // shares one later PostgreSQL transaction timestamp, irrespective of ID.
    const batch = { projectId, now: later() };
    await processed(db, processRewardBatch(principal, batch));
    await processed(db, processAttributionBatch(principal, batch));
    await processed(db, processRewardBatch(principal, batch));
    const rows = await readAll(count, async (cursor) => {
      const page = await accepted(db, diagnoseManagedEvent(principal, { ...input, ...cursor }));
      expect(page.event.id).toBe(eventId);
      expect(page.evaluationsLimit).toBe(100);
      return page.evaluations;
    });
    const evaluation = schema.rewardEvaluation;
    const actual = await db.select({
      id: evaluation.id,
      at: sql<string>`${evaluation.createdAt}::text`,
      outcome: evaluation.outcome,
    }).from(evaluation)
      .where(and(eq(evaluation.projectId, projectId), eq(evaluation.eventId, eventId)))
      .orderBy(desc(evaluation.createdAt), desc(evaluation.id));
    expect(rows.map(({ id, outcome }) => ({ id, outcome }))).toEqual(
      actual.map(({ id, outcome }) => ({ id, outcome })),
    );
    const earned = rows.filter((row) => row.outcome === "earned");
    expect(earned).toHaveLength(count ? 1 : 0);
    const reward = schema.earnedReward;
    const [sum] = await db
      .select({ amount: sql<string>`coalesce(sum(${reward.amountMinor}), 0)::text` })
      .from(reward)
      .innerJoin(evaluation, eq(evaluation.id, reward.evaluationId))
      .where(and(eq(reward.projectId, projectId), eq(evaluation.eventId, eventId)));
    expect(sum?.amount).toBe(String(37 * earned.length));
    if (count === 101) {
      expect(new Set(actual.slice(0, 100).map((row) => row.at)).size).toBe(1);
      expect(rows[100]?.outcome).toBe("earned");
      expect(await accepted(db, catalog("diagnoseEvent", principal, {
        ...input, beforeId: rows[99]!.id,
      }))).toMatchObject({ evaluations: [rows[100]] });
      expect(await failure(diagnoseManagedEvent(principal, {
        ...input, beforeId: otherEventCursor,
      }))).toMatchObject({ code: "invalid" });
      expect(await failure(diagnoseManagedEvent(backend(world.p2), {
        projectId: world.p2.projectId, eventId, beforeId: rows[99]!.id,
      }))).toMatchObject({ code: "not_found" });
    }
    otherEventCursor = rows[0]?.id;
  }
}, 60_000);

it("lastRecordReachable: reads attempts across replays without sending or losing a tied row", async () => {
  const p = world.p2;
  const principal = backend(p);
  const { projectId } = p;
  const origin = "https://receiver.refref.test:8443";
  const transport = {
    allowedOrigins: new Set([origin]),
    allowPrivateTargets: false,
    resolve: async () => ["192.0.2.3"],
    send: async () => 204,
  };
  await accepted(db, createWebhookEndpoint(principal, {
    projectId, url: `${origin}/history`, eventTypes: ["referral.created"],
  }, transport));
  await refer(p, "first");
  await refer(p, "second");
  const deliveries = () => accepted(db, listWebhookDeliveries(principal, { projectId }));
  const [delivery, other] = await deliveries();
  if (!delivery || !other) throw new Error("Expected two deliveries");
  const input = { projectId, deliveryId: delivery.id };
  const attempts = (cursor: { beforeId?: string }) =>
    accepted(db, listWebhookAttempts(principal, { ...input, ...cursor }));
  let sent = 0;
  const time = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now: time });
  try {
    for (const count of sizes) {
      while (sent < count) {
        if (sent) await accepted(db, resendWebhookDelivery(principal, input));
        expect(await processWebhookBatch(db, transport)).toEqual({
          attempted: sent ? 1 : 2, succeeded: sent ? 1 : 2, failures: [],
        });
        sent++;
      }
      const rows = await readAll(count, attempts);
      const a = schema.webhookDeliveryAttempt;
      const actual = await db.select({ id: a.id, duration: a.durationMs })
        .from(a)
        .where(and(eq(a.projectId, projectId), eq(a.deliveryId, delivery.id)))
        .orderBy(desc(a.attemptedAt), desc(a.id));
      expect(rows.map((row) => row.id)).toEqual(actual.map((row) => row.id));
      expect(rows.reduce((sum, row) => sum + row.durationMs, 0)).toBe(
        actual.reduce((sum, row) => sum + row.duration, 0),
      );
      if (count === 101) {
        expect(new Set(rows.map((row) => row.attemptedAt.getTime())).size).toBe(1);
        const continuation = { ...input, beforeId: rows[99]!.id };
        expect(await accepted(db, catalog("listWebhookAttempts", principal, continuation)))
          .toEqual([{ ...rows[100], attemptedAt: new Date(time).toISOString() }]);
        expect(await failure(listWebhookAttempts(principal, {
          ...continuation, deliveryId: other.id,
        }))).toMatchObject({ code: "invalid" });
        expect(await failure(catalog("listWebhookAttempts", backend(world.p1), continuation)))
          .toMatchObject({ code: "not_found" });
        expect(await failure(listWebhookAttempts(backend(world.p1), {
          ...continuation, projectId: world.p1.projectId,
        }))).toMatchObject({ code: "invalid" });
      }
      if (count === 201) {
        // A new attempt while reading page one must not shift page two.
        vi.setSystemTime(time + 1000);
        await accepted(db, resendWebhookDelivery(principal, input));
        expect(await processWebhookBatch(db, transport)).toMatchObject({ succeeded: 1 });
        expect(await attempts({ beforeId: rows[99]!.id })).toEqual(rows.slice(100, 200));
        expect((await attempts({}))[0]?.attemptedAt.getTime()).toBe(time + 1000);
      }
    }
    expect((await deliveries()).find((row) => row.id === delivery.id)).toMatchObject({
      state: "succeeded", attemptCount: 1,
    });
    expect(await processWebhookBatch(db, transport)).toEqual({ attempted: 0, succeeded: 0, failures: [] });
  } finally {
    vi.useRealTimers();
  }
}, 60_000);

it("lastRecordReachable: continues the profile preview for that participant only", async () => {
  const p = world.p3;
  const principal = backend(p);
  const { projectId, referrerParticipantId } = p;
  const eventIds: string[] = [];
  const referralIds: string[] = [];
  for (let n = 0; n < 101; n++) {
    const { eventId } = await accepted(db, intakeEvent(principal, {
      projectId,
      type: "purchase",
      participant: individual(p.referrerExternalId),
      purchase: {
        resourceType: "invoice", externalResourceId: `invoice-${n}`,
        paidAt: (await serverNow(db)).toISOString(), currency: "USD", currencyExponent: 2,
        paidAmountMinor: "1000", taxMinor: "0", commissionableAmountMinor: "1000",
      },
    }));
    eventIds.push(eventId);
    referralIds.push((await refer(p, `customer-${n}`)).referralId);
  }
  const preview = await accepted(db, getParticipant(principal, { projectId, id: referrerParticipantId }));
  expect(preview.referrals).toHaveLength(100);
  expect(preview.events).toHaveLength(100);
  const moreEvents = {
    projectId, participantId: referrerParticipantId, beforeId: preview.events[99]!.id,
  };
  const moreReferrals = {
    projectId, referrerParticipantId, beforeId: preview.referrals[99]!.id,
  };
  const events = await accepted(db, listEvents(principal, moreEvents));
  const referrals = await accepted(db, listReferrals(principal, moreReferrals));
  expect([...preview.events, ...events].map((row) => row.id).sort()).toEqual(eventIds.sort());
  expect([...preview.referrals, ...referrals].map((row) => row.id).sort()).toEqual(referralIds.sort());
  expect(await failure(listEvents(principal, {
    ...moreEvents, participantId: p.refereeParticipantId,
  }))).toMatchObject({ code: "invalid" });
  expect(await failure(listReferrals(principal, {
    ...moreReferrals, referrerParticipantId: p.refereeParticipantId,
  }))).toMatchObject({ code: "invalid" });
  expect(await failure(listEvents(principal, { ...moreEvents, offset: 1 })))
    .toMatchObject({ code: "invalid" });
}, 60_000);
