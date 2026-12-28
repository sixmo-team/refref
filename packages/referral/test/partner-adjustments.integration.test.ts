import { partnerSchema as p, settlementSchema as s, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { acceptClassic, partnerOffer, adjustPartnerPurchase } from "../src/index.js";
import { codeStats } from "../src/partner/code-stats.js";
import { adjustmentFixture } from "./partner-adjustment-fixture.js";

let cluster: Awaited<ReturnType<typeof startPostgres>>, world: TenantWorld, db: DBType;
beforeAll(async () => {
  cluster = await startPostgres();
  db = drizzle(await migratedDatabase(cluster, "partner_adjustments"), { schema });
  world = await createTenantWorld(db.$client);
}, 60_000);
afterAll(async () => { await cluster?.close(); });
const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
async function sell(f: Awaited<ReturnType<typeof adjustmentFixture>>, amount = "1010") {
  const { reservationId } = await run(partnerOffer(f.key, "reserve", f.request));
  await run(partnerOffer(f.key, "bind", f.bind(reservationId, amount)));
  const input = f.settle(reservationId, amount);
  const receipt = await run(partnerOffer(f.key, "settle", input));
  return { receipt, input };
}

it("partialThenRestore: accumulate in posting order and reverse only the proven debit; the sale ACK never changes", async () => {
  const f = await adjustmentFixture(db, world, "partial");
  const { receipt, input } = await sell(f);
  const commissionId = receipt.purchase!.rewards[0]!.id;
  const adjust = (body: object) => run(adjustPartnerPurchase(f.adjuster, body));
  const byId = eq(s.commissionNet.id, commissionId);
  const net = async () => (await db.select({ value: s.commissionNet.netMinor }).from(s.commissionNet).where(byId))[0]!.value;
  const series = [await net()];
  for (const body of [f.debit, f.other, f.restore]) {
    const result = await adjust(body);
    expect(result).toMatchObject({ state: "applied", duplicate: false });
    expect(await adjust(body)).toEqual({ ...result, duplicate: true });
    series.push(await net());
  }
  expect(series).toEqual([101n, 71n, 51n, 71n]);
  const deltas = await db.select({ amount: s.commissionDelta.deltaMinor }).from(s.commissionDelta)
    .innerJoin(s.adjustment, eq(s.adjustment.id, s.commissionDelta.adjustmentId))
    .where(eq(s.commissionDelta.commissionId, commissionId)).orderBy(asc(s.adjustment.applicationSequence));
  expect(deltas.map(row => row.amount)).toEqual([-30n, -20n, 20n]);
  expect(await adjust({ ...f.restore, externalOperationId: "excess", amountMinor: "1" })).toMatchObject({ state: "review" });
  expect(await net()).toBe(71n);
  expect(await run(partnerOffer(f.key, "settle", input))).toEqual({ ...receipt, duplicate: true });
});

it("debitBeforePayment: pending and out-of-order restoration drain on the original purchase; one posting per rule", async () => {
  const f = await adjustmentFixture(db, world, "arrivals");
  const adjust = (body: object) => run(adjustPartnerPurchase(f.adjuster, body));
  const pre = await adjust(f.restore);
  expect(pre.state).toBe("pending");
  expect((await adjust(f.debit)).state).toBe("pending");
  const { receipt } = await sell(f);
  expect((await adjust(f.restore)).state).toBe("pending");
  const race = await Promise.all([adjust(f.other), adjust(f.other)]);
  expect(race.map(r => r.duplicate).sort()).toEqual([false, true]);
  expect(await adjust(f.restore)).toEqual({ ...pre, state: "applied", duplicate: true });
  expect(await db.$count(s.commissionDelta, eq(s.commissionDelta.projectId, f.projectId))).toBe(6);
  const [net] = await db.select().from(s.commissionNet).where(eq(s.commissionNet.id, receipt.purchase!.rewards[0]!.id));
  expect(net?.netMinor).toBe(71n);
  const conflicting = await run(adjustPartnerPurchase(f.adjuster, { ...f.other, amountMinor: "201" }).pipe(
    Effect.match({ onSuccess: () => "unexpected", onFailure: error => error.code })));
  expect(conflicting).toBe("conflict");
});

it("a closed unpaid invoice moves both early and late debits to review without creating credit", async () => {
  const f = await adjustmentFixture(db, world, "unpaid");
  const { reservationId } = await run(partnerOffer(f.key, "reserve", f.request));
  await run(partnerOffer(f.key, "bind", f.bind(reservationId, "1000")));
  const pending = await run(adjustPartnerPurchase(f.adjuster, f.debit));
  expect(pending.state).toBe("pending");
  await run(partnerOffer(f.key, "release", f.release(reservationId)));
  expect(await db.select().from(s.adjustment).where(eq(s.adjustment.id, pending.adjustmentId)))
    .toMatchObject([{ state: "review", reason: "not_paid", purchaseId: null }]);
  expect(await run(adjustPartnerPurchase(f.adjuster, f.debit))).toEqual({ ...pending, state: "review", duplicate: true });
  expect((await run(adjustPartnerPurchase(f.adjuster, f.other))).state).toBe("review");
  expect(await db.$count(s.commissionDelta, eq(s.commissionDelta.projectId, f.projectId))).toBe(0);
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, f.projectId))).toBe(0);
});

it("an early order debit is not left pending or applied to a classic fact without frozen terms", async () => {
  const f = await adjustmentFixture(db, world, "major");
  const debit = { ...f.debit, resourceType: "order" };
  const pending = await run(adjustPartnerPurchase(f.adjuster, debit));
  expect(pending.state).toBe("pending");
  const key = { ...f.key, grant: { ...f.key.grant, actions: ["classic" as const], programId: null } };
  await run(acceptClassic(key, "partner", "purchase", { productId: f.projectId, timestamp: debit.occurredAt,
    payload: { userId: debit.customerExternalId, orderId: debit.orderId, orderAmount: 10, currency: debit.currency } }));
  expect(await db.select().from(s.adjustment).where(eq(s.adjustment.id, pending.adjustmentId)))
    .toMatchObject([{ state: "review", purchaseId: null }]);
  expect(await db.$count(s.commissionDelta, eq(s.commissionDelta.projectId, f.projectId))).toBe(0);
});

it("a fully refunded int8 invoice stays exact on the ACK and is counted once across both commission rules", async () => {
  const f = await adjustmentFixture(db, world, "bigpaid");
  const amountMinor = "9223372036854775807";
  const { receipt, input } = await sell(f, amountMinor);
  expect(receipt.purchase?.rewards.map(r => r.amountMinor)).toEqual(["922337203685477581", "461168601842738790"]);
  expect((await run(adjustPartnerPurchase(f.adjuster, { ...f.debit, amountMinor }))).state).toBe("applied");
  const at = Date.parse(input.confirmedAt);
  const stats = await db.transaction(tx => codeStats(tx, world.users.memberA.userId, f.projectId, new Date(at), new Date(at + 1)));
  expect(stats).toMatchObject([{ codeId: f.a.codeId, metrics: [{ paidPurchases: 1, paidAmountMinor: 9223372036854775807n,
    adjustedPaidMinor: -9223372036854775807n, netPaidMinor: 0n, adjustedMinor: -1383505805528216371n, netMinor: 0n }] }]);
  expect(await run(partnerOffer(f.key, "settle", input))).toEqual({ ...receipt, duplicate: true });
});

it("receiptOrder: apply parked credits before later charges irrespective of provider time or generated IDs", async () => {
  for (const early of [false, true]) {
    const f = await adjustmentFixture(db, world, early ? "creditfirst" : "debitfirst");
    const first = { ...f.other, amountMinor: "700" }, credit = { ...f.restore, amountMinor: "700" };
    const second = { ...f.debit, amountMinor: "600" };
    for (const fact of early ? [credit, first, second] : [first, credit, second])
      expect((await run(adjustPartnerPurchase(f.adjuster, fact))).state).toBe("pending");
    await sell(f, "1000");
    const a = s.adjustment;
    const rows = await db.select().from(a).where(eq(a.projectId, f.projectId)).orderBy(asc(a.applicationSequence));
    expect(rows.map(r => [r.receiptSequence, r.remainingPaidMinor])).toEqual([[early ? 2 : 1, 300n], [early ? 1 : 2, 1000n], [3, 400n]]);
  }
});

it("programScope: an early fact cannot hold another program’s purchase, and a known foreign invoice is refused", async () => {
  const f = await adjustmentFixture(db, world, "scopehold");
  const id = "other-program";
  await db.insert(p.program).values({ id, projectId: f.projectId, templateId: "double-sided", name: "Other", mode: "classic", status: "draft" });
  const other = { ...f.adjuster, grant: { ...f.adjuster.grant, programId: id } };
  const early = { ...f.debit, programId: id };
  const parked = await run(adjustPartnerPurchase(other, early));
  expect(parked.state).toBe("pending");
  const { reservationId } = await run(partnerOffer(f.key, "reserve", f.request));
  await run(partnerOffer(f.key, "bind", f.bind(reservationId, "1010")));
  expect(await run(adjustPartnerPurchase(other, early))).toEqual({ ...parked, state: "pending", duplicate: true });
  await run(partnerOffer(f.key, "settle", f.settle(reservationId, "1010")));
  expect(await run(adjustPartnerPurchase(other, early))).toEqual({ ...parked, state: "review", duplicate: true });
  expect(await run(Effect.flip(adjustPartnerPurchase(f.adjuster, f.debit)))).toMatchObject({ code: "conflict" });
  expect(await run(Effect.flip(adjustPartnerPurchase(other, { ...early, externalOperationId: "again" })))).toMatchObject({ code: "conflict" });
  expect(await db.select().from(s.adjustment).where(eq(s.adjustment.projectId, f.projectId))).toMatchObject([{ state: "review", purchaseId: null, programId: id }]);
  expect(await db.$count(s.commissionDelta, eq(s.commissionDelta.projectId, f.projectId))).toBe(0);
});

it("unapprovedPolicy: missing proof and amount above the remaining paid amount hold without inventing a debit", async () => {
  for (const admitted of [true, false]) {
    const f = await adjustmentFixture(db, world, admitted ? "excess" : "unsigned", admitted);
    await sell(f);
    const reply = await run(adjustPartnerPurchase(f.adjuster, { ...f.debit, amountMinor: admitted ? "1011" : "1" }));
    expect(reply.state).toBe("review");
    expect(await db.$count(s.commissionDelta, eq(s.commissionDelta.projectId, f.projectId))).toBe(0);
    expect(await db.$count(p.application, and(eq(p.application.projectId, f.projectId), eq(p.application.kind, "paid")))).toBe(1);
  }
});
