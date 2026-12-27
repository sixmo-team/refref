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
  createWorkspaceProject,
  migratedDatabase,
  type TenantProject,
  type TenantWorld,
} from "../../coredb/test/tenant-world.js";
import {
  catalogOperations,
  noWebhookTransport,
  runCatalogOperation,
} from "../src/catalog.js";
import {
  getAnalyticsPeriod, getParticipant, getProgramSummary, getReward, listEvents, listPurchases,
  listPurchaseTotals, listReferrals, listRewards,
} from "../src/console.js";
import { intakePurchaseAdjustment, processAdjustmentBatch } from "../src/adjustments.js";
import { createCustomUnit } from "../src/custom-units.js";
import { joinProgram } from "../src/partner/membership.js";
import { submitPaidHistory } from "../src/evidence.js";
import { voidReferral } from "../src/referral-void.js";
import { processRewardBatch } from "../src/earning.js";
import { intakeEvent } from "../src/events.js";
import { diagnoseManagedEvent } from "../src/management.js";
import { processAttributionBatch } from "../src/processing.js";
import { enrollParticipant, publishAttributionPolicy, serverNow } from "../src/programs.js";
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
import { hold, waitingFor } from "./helpers.js";
import { portalSales, publishFixture } from "./partner-portal-fixture.js";
import { accepted, later, processed, refundInput } from "./tenant-facts.js";

let closeDatabase: (() => Promise<void>) | undefined;
let db: DBType;
let analyticsDb: DBType;
let world: TenantWorld;
beforeAll(async () => {
  const cluster = await startPostgres();
  closeDatabase = cluster.close;
  const client = await migratedDatabase(cluster, "long_history");
  db = drizzle(client, { schema });
  world = await createTenantWorld(client);
  analyticsDb = drizzle(await migratedDatabase(cluster, "native_period"), { schema });
  await createTenantWorld(analyticsDb.$client);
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
const refer = (p: TenantProject, externalId: string, connection = db) =>
  accepted(connection, recordReferral(backend(p), {
    projectId: p.projectId,
    programId: p.programId,
    refCode: p.refCode,
    referee: individual(externalId),
  }));
const failure = <A>(operation: Effect.Effect<A, ReferralError, Database>, connection = db) =>
  Effect.runPromise(
    operation.pipe(Effect.flip, Effect.provideService(Database, connection)),
  );
function catalog(name: string, principal: Principal, input: unknown) {
  const op = catalogOperations.find((entry) => entry.name === name);
  if (!op) throw new Error(`Unknown operation ${name}`);
  return runCatalogOperation(op, principal, input, {
    webhookTransport: noWebhookTransport,
  });
}
const sizes = [0, 1, 99, 100, 101, 201];

it("backdatedPurchaseDoesNotLoseConversion: one native buyer beyond the first 100 and 250 rows", async () => {
  const db = analyticsDb;
  const p = world.p2;
  const { projectId, programId } = p;
  const principal = backend(p);
  const user: Principal = { kind: "user", workspaceId: p.workspaceId, id: world.users.memberA.userId };
  const input = {
    projectId, programId, start: "2024-01-02T00:00:00Z", end: "2024-01-04T00:00:00Z",
    previousStart: "2023-12-31T00:00:00Z", previousEnd: "2024-01-02T00:00:00Z",
    grain: "day", timeZone: "UTC",
  };
  const buyer = individual(p.refereeExternalId);
  const batch = { projectId, now: later(), limit: 500 };
  await accepted(db, intakeEvent(principal, {
    projectId, type: "signup", participant: buyer, sourceEventId: "history-signup",
    occurredAt: input.start,
  }));
  await processed(db, processAttributionBatch(principal, batch));
  await processed(db, processRewardBatch(principal, batch));
  const pay = (id: string, participant: typeof buyer, paidAt: string, currency = "USD", amount = "123") =>
    accepted(db, intakeEvent(principal, {
      projectId, type: "purchase", participant, purchase: {
        resourceType: "invoice", externalResourceId: id, paidAt, currency,
        currencyExponent: currency === "JPY" ? 0 : 2,
        paidAmountMinor: amount, taxMinor: "0", commissionableAmountMinor: amount,
      },
    }));
  const first = () => pay("original", buyer, "2024-01-03T00:00:00Z");
  await first();
  await first();
  for (let i = 0; i < 99; i++) await pay(`later-${i}`, individual("other-buyer"), input.end);
  await pay("backdated", individual("other-buyer"), "2024-01-01T10:00:00Z");
  expect((await accepted(db, listPurchases(user, { projectId })))
    .some((row) => row.participantId === p.refereeParticipantId)).toBe(false);
  const read = () => accepted(db, getAnalyticsPeriod(user, input));
  const period = await read();
  expect(period.current).toMatchObject({
    signups: 1, known: 1, paid: 1, purchases: 1,
    revenue: [{ currency: "USD", exponent: 2, amount: 123n }],
    series: [{ index: 0, signups: 1 }, { index: 1, purchases: 1 }],
    byReferrer: [{ id: p.referrerParticipantId, paid: 1, known: 1 }],
  });
  const [row] = await accepted(db, listReferrals(user, { projectId, offset: 0 }));
  expect(row).toMatchObject({ facts: { purchaseCount: 1, known: true, revenue: period.current.revenue } });
  expect((await accepted(db, listReferrals(principal, { projectId })))[0]).not.toHaveProperty("facts");
  expect(await failure(getAnalyticsPeriod(principal, input), db)).toMatchObject({ code: "not_found" });
  expect(await failure(getAnalyticsPeriod(user, { ...input, programId: world.p1.programId }), db))
    .toMatchObject({ code: "not_found" });
  expect(await failure(getAnalyticsPeriod(user, { ...input, projectId: world.p3.projectId }), db))
    .toMatchObject({ code: "not_found" });
  const journey = { projectId, referralId: row!.id };
  for (const actor of [principal, user]) {
    const listed = await accepted(db, catalog("listReferrals", actor, { projectId, offset: "0" }));
    expect(listed).toMatchObject([{ id: row!.id }]);
    expect(listed).not.toMatchObject([{ facts: expect.anything() }]);
    expect(await failure(catalog("listPurchases", actor, { ...journey, offset: "0" }), db))
      .toMatchObject({ code: "invalid" });
  }
  expect(await failure(listPurchases(principal, journey), db)).toMatchObject({ code: "not_found" });
  expect(await failure(listRewards(principal, journey), db)).toMatchObject({ code: "not_found" });
  expect(await failure(listPurchases(user, { ...journey, projectId: world.p1.projectId }), db))
    .toMatchObject({ code: "not_found" });
  await pay("edge", buyer, input.end, "JPY");
  expect((await read()).current).toMatchObject({ purchases: 1, revenue: period.current.revenue });
  // March 10 in New York is a 23-hour day. Both instants straddle local midnight.
  await pay("before-midnight", buyer, "2024-03-11T03:59:59.999Z");
  await pay("midnight", buyer, "2024-03-11T04:00:00Z", "JPY");
  const dst = await accepted(db, getAnalyticsPeriod(user, {
    ...input, timeZone: "America/New_York",
    start: "2024-03-10T05:00:00Z", end: "2024-03-11T14:00:00Z",
    previousStart: "2024-03-08T05:00:00Z", previousEnd: "2024-03-09T15:00:00Z",
  }));
  expect(dst.current.series).toMatchObject([
    { index: 0, revenue: [{ currency: "USD", amount: 123n }] },
    { index: 1, revenue: [{ currency: "JPY", amount: 123n }] },
  ]);
  // The reader has resolved the program, but cannot yet read the signup
  // cohort. A payment committed now belongs only to the next snapshot.
  const gate = hold(db, (tx) => tx.execute(sql`lock table ${schema.earnedReward} in access exclusive mode`));
  const pid = await gate.pid;
  const reading = read();
  try {
    await expect.poll(() => waitingFor(db, pid)).toHaveLength(1);
    await pay("during-read", buyer, "2024-01-03T02:00:00Z");
  } finally {
    await gate.release();
  }
  expect((await reading).current).toMatchObject({ purchases: 1, revenue: period.current.revenue });
  expect((await read()).current).toMatchObject({ purchases: 2, revenue: [{ amount: 246n }] });
  await pay("large", buyer, "2024-01-03T03:00:00Z", "USD", "9223372036854775807");
  expect((await read()).current.revenue).toEqual([
    { currency: "USD", exponent: 2, amount: 9223372036854776053n },
  ]);
  // The all-time referral includes the end boundary and both DST payments.
  const lifetime = (await accepted(db, listReferrals(user, { projectId })))[0]?.facts;
  expect(lifetime?.purchaseCount).toBe(6);
  expect(lifetime?.revenue).toEqual([
    { currency: "JPY", exponent: 0, amount: 246n },
    { currency: "USD", exponent: 2, amount: 9223372036854775807n + 3n * 123n },
  ]);
  for (let n = 0; n < 250; n++) await refer(p, `later-referral-${n}`, db);
  expect((await read()).current).toMatchObject({ signups: 1, paid: 1, known: 1 });
  await accepted(db, submitPaidHistory(principal, {
    projectId, sourceEvidenceId: "incomplete", participant: individual("later-referral-0"),
    coverage: { from: input.start, through: input.end, complete: false, purchaseKeys: [] },
    sourceSnapshot: { source: "merchant" },
  }));
  const all = () => accepted(db, getAnalyticsPeriod(user, {
    projectId, programId, start: "all", end: later().toISOString(), grain: "day", timeZone: "UTC",
  }));
  expect((await all()).current).toMatchObject({ signups: 251, known: 250, paid: 1 });
  const referrerTotals = () => accepted(db, listPurchaseTotals(user, {
    projectId, participantIds: [p.referrerParticipantId],
  }));
  expect(await referrerTotals()).toMatchObject([
    { referralCount: 251, knownReferralCount: 250, paidReferralCount: 1 },
  ]);
  await accepted(db, voidReferral(user, {
    projectId, referralId: row!.id, operationKey: "void-history", reasonCode: "fraud", reason: "Fraud",
  }));
  expect((await read()).current).toMatchObject({ signups: 0, paid: 0, purchases: 0, revenue: [] });
  expect(await referrerTotals()).toMatchObject([
    { referralCount: 250, knownReferralCount: 249, paidReferralCount: 0 },
  ]);
  expect((await all()).current.signups).toBe(
    (await accepted(db, getProgramSummary(user, { projectId, programId }))).referrals,
  );
  expect((await accepted(db, listReferrals(user, { projectId, offset: 250 })))[0]?.void)
    .toMatchObject({ reason: "Fraud" });
}, 60_000);

it("keeps a partner order and its commissions out of a native buyer's conversion", async () => {
  const db = analyticsDb;
  const p = world.p3;
  const { projectId, programId, workspaceId } = p;
  const user: Principal = { workspaceId, kind: "user", id: world.users.ownerB.userId };
  await refer(p, p.refereeExternalId, db);
  const { termsId } = await publishFixture(db, projectId, programId, user.id);
  const { codeId } = await db.transaction(tx =>
    joinProgram(tx, world.users.ownerA.userId, programId, termsId, "period10"));
  await portalSales(db, p, codeId);
  const period = await accepted(db, getAnalyticsPeriod(user, {
    projectId, programId, start: "all", end: later().toISOString(), grain: "day", timeZone: "UTC",
  }));
  expect(period.current).toMatchObject({
    signups: 1, known: 0, paid: 0, revenue: [], rewards: [], rewardCount: 0, purchases: 0,
  });
  const [row] = await accepted(db, listReferrals(user, { projectId }));
  expect(row?.facts).toMatchObject({ known: false, purchaseCount: 0, revenue: [], rewards: [] });
  expect(await accepted(db, listPurchaseTotals(user, {
    projectId, participantIds: [row!.referrerParticipantId, row!.refereeParticipantId, world.p1.refereeParticipantId],
  }))).toMatchObject([
    { participantId: row!.referrerParticipantId, referralCount: 1, knownReferralCount: 0, paidReferralCount: 0 },
    { participantId: row!.refereeParticipantId, known: false, purchaseCount: 0, paid: [] },
  ]);
});

it("counts 101 orders once, beyond 250 rewards, and separates refunds, custom units and loyalty", async () => {
  const db = analyticsDb;
  const { workspaceId, projectId, programId } = await createWorkspaceProject(db.$client, "multireward");
  const user: Principal = { kind: "user", workspaceId, id: "operator" };
  const key: Principal = { kind: "api_key", workspaceId, id: "merchant", environment: "live" };
  const referrer = individual("referrer");
  const participant = { kind: "group", externalId: "team" };
  await accepted(db, publishAttributionPolicy(user, { projectId, changeNote: "Launch" }));
  await accepted(db, enrollParticipant(user, { projectId, programId, participant: referrer }));
  const { referralId, refereeParticipantId } = await accepted(db, recordReferral(user, {
    projectId, programId, referrer, referee: participant,
  }));
  const loyalty = await createLoyaltyProgram(db, projectId, [refereeParticipantId]);
  const unit = await accepted(db, createCustomUnit(user, { projectId, key: "seat", name: "Seat", namePlural: "Seats" }));
  for (const [role, amount] of [["referrer", 100], ["referee", 50], ["referrer", 0], ["subject", 20]] as const) {
    await accepted(db, createBenefitRule(user, {
      projectId, programId: role === "subject" ? loyalty : programId, eventType: "purchase",
      beneficiaryRole: role, purpose: "bonus", name: `${role} ${amount}`,
      terms: {
        durationMode: "lifetime", changeNote: "Launch",
        ...(amount ? { benefitKind: "credit", calculation: "fixed", currency: "USD",
          currencyExponent: 2, fixedAmountMinor: String(amount) }
          : { benefitKind: "custom", calculation: "fixed_quantity", unitKey: unit.key, quantity: 2 }),
      },
    }));
  }
  const paidAt = (await serverNow(db)).toISOString();
  const purchaseKeys = Array.from({ length: 101 }, (_, i) => ({
    resourceType: "invoice", externalResourceId: `order-${i}`,
  }));
  for (const resource of purchaseKeys)
    await accepted(db, intakeEvent(key, {
      type: "purchase", projectId, participant, purchase: {
        ...resource, paidAt, currency: "USD", currencyExponent: 2,
        paidAmountMinor: "1000", commissionableAmountMinor: "1000", taxMinor: "0",
      },
    }));
  const batch = { projectId, limit: 500, now: later() };
  await processed(db, processAttributionBatch(key, batch));
  await accepted(db, submitPaidHistory(key, {
    projectId, participant, sourceEvidenceId: "invoice-history", sourceSnapshot: { source: "merchant" },
    coverage: { from: "2024-01-01T00:00:00Z", through: paidAt, complete: true, purchaseKeys },
  }));
  await processed(db, processRewardBatch(key, batch));
  await accepted(db, intakePurchaseAdjustment(key, refundInput({ projectId }, {
    externalResourceId: "order-0", externalOperationId: "refund", reason: "Partial refund",
    occurredAt: (await serverNow(db)).toISOString(),
  })));
  await processed(db, processAdjustmentBatch(key, batch));
  const input = {
    projectId, start: new Date(Date.now() - 86400000).toISOString(), end: later().toISOString(),
    previousStart: new Date(Date.now() - 3 * 86400000).toISOString(),
    previousEnd: new Date(Date.now() - 2 * 86400000).toISOString(), grain: "day", timeZone: "UTC",
  };
  const project = await accepted(db, getAnalyticsPeriod(user, input));
  const referral = await accepted(db, getAnalyticsPeriod(user, { ...input, programId }));
  expect(project.current).toMatchObject({
    purchases: 101, signups: 1, paid: 1, known: 1, repeatBuyers: 1, rewardCount: 404,
    revenue: [{ amount: 101000n }], rewards: [{ amount: 17153n }], adjustments: [{ amount: -17n }],
    custom: [{ id: unit.id, quantity: 202n }], referralRewards: [{ amount: 15135n }],
    byReferrer: [{ rewards: [{ amount: 10090n }], purchases: 101 }],
  });
  expect(referral.current).toMatchObject({
    revenue: project.current.revenue, rewards: project.current.referralRewards,
    adjustments: [{ amount: -15n }], rewardCount: 303, byProgram: [{ beneficiaries: 2 }],
  });
  const [row] = await accepted(db, listReferrals(user, { projectId }));
  expect(row?.facts).toMatchObject({ purchaseCount: 101, referee: { kind: "group" }, revenue: project.current.revenue });
  const purchases = await readAll(101, cursor => accepted(db, listPurchases(user, { projectId, referralId, ...cursor })));
  expect(new Set(purchases.map(p => p.id)).size).toBe(101);
  const ledger = [];
  let beforeId: string | undefined;
  do {
    const page = await accepted(db, listRewards(user, { projectId, referralId, beforeId }));
    ledger.push(...page);
    beforeId = page.length === 50 ? page.at(-1)?.id : undefined;
  } while (beforeId);
  expect(new Set(ledger.map(r => r.id)).size).toBe(303);
  expect(ledger.reduce((sum, r) => sum + (r.netAmountMinor ?? 0n), 0n)).toBe(15135n);
  const original = purchases.find(purchase => purchase.externalResourceId === "order-0")!;
  const adjusted = ledger.find(reward => reward.purchaseId === original.id && reward.amountMinor === 100n)!;
  const detail = () => accepted(db, getReward(user, { projectId, id: adjusted.id }));
  expect(await detail()).toMatchObject({
    netAmountMinor: 90n,
    history: {
      purchase: { id: original.id, paidAmountMinor: 1000n },
      adjustments: [{ rewardId: adjusted.id, signedAmountMinor: -10n }], adjustmentsComplete: true,
    },
  });
  expect(await accepted(db, getReward(key, { projectId, id: adjusted.id }))).not.toHaveProperty("history");
  const change = refundInput({ projectId }, {
    externalResourceId: "order-0", externalOperationId: "restore", reason: "Reverse refund",
    occurredAt: (await serverNow(db)).toISOString(),
  });
  await accepted(db, intakePurchaseAdjustment(key, {
    ...change, kind: "restoration", reversesExternalOperationId: "refund", eligibleBaseDeltaMinor: "100",
  }));
  await processed(db, processAdjustmentBatch(key, batch));
  expect(await detail()).toMatchObject({
    netAmountMinor: 100n,
    history: { adjustments: [{ signedAmountMinor: 10n }, { signedAmountMinor: -10n }], adjustmentsComplete: true },
  });
  for (let n = 0; n < 99; n++)
    await accepted(db, intakePurchaseAdjustment(key, {
      ...change, externalOperationId: `partial-${n}`, eligibleBaseDeltaMinor: "-1", reason: "Partial refund",
    }));
  await processed(db, processAdjustmentBatch(key, batch));
  const capped = await detail();
  expect(capped).toMatchObject({ netAmountMinor: 90n, history: { adjustmentsComplete: false } });
  expect(capped.history?.adjustments).toHaveLength(100);
  expect(capped.history?.adjustments.every(row => row.rewardId === adjusted.id)).toBe(true);
}, 60_000);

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

it("continues after delivery 50 in its own project without retrying any pending sends", async () => {
  const p = world.p1, db = analyticsDb;
  const principal = backend(p), { projectId } = p;
  const origin = "https://receiver.refref.test:8443";
  await accepted(db, createWebhookEndpoint(principal, {
    projectId, url: `${origin}/history`, eventTypes: ["referral.created"],
  }, { allowedOrigins: new Set([origin]), allowPrivateTargets: false }));
  const page = (offset: number) => accepted(db, listWebhookDeliveries(principal, { projectId, offset }));
  for (let i = 0; i < 50; i++) await refer(p, `page-${i}`, db);
  const initial = await page(0);
  expect(initial).toHaveLength(50);
  expect(await page(50)).toEqual([]);
  await refer(p, "next-page", db);
  const delivery = schema.webhookDelivery;
  const all = await db.select({ id: delivery.id }).from(delivery).where(eq(delivery.projectId, projectId))
    .orderBy(desc(delivery.createdAt), desc(delivery.id));
  const first = await page(0), last = await page(50);
  expect(first).toHaveLength(50);
  expect(last).toHaveLength(1);
  expect([...first, ...last].map(row => row.id)).toEqual(all.map(row => row.id));
  expect(await failure(listWebhookDeliveries(backend(world.p2), { projectId, offset: 50 }), db)).toMatchObject({ code: "not_found" });
  expect(await page(50)).toEqual(last);
  expect(await db.$count(schema.webhookDeliveryAttempt, eq(schema.webhookDeliveryAttempt.projectId, projectId))).toBe(0);
}, 60_000);
