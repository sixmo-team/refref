import { partnerSchema as p, schema, settlementSchema as s } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { portalOperation } from "../src/partner/portal.js";
import { claimPayout, completePayout, requestPayout } from "../src/partner/payouts.js";
import { commissionResult, decideCommission, disburseLegacy, wallet } from "../src/partner/settlement.js";
import { lockProgramParticipant } from "../src/participants.js";
import { ownerCommissions, ownerWallet } from "../src/partner/payout-views.js";
import { hold, waitingFor } from "./helpers.js";
import { settlementFixture } from "./partner-settlement-fixture.js";

it("separateAmounts: pool signed approved cash once across programs, never currencies, dates or projects", async () => {
  const { db, projectId, participantId, credit, request, userId, actor, world } = await settlementFixture();
  await db.insert(p.program).values({ id: "second", projectId, name: "Two", mode: "classic", templateId: "double-sided", status: "active" });
  await db.insert(p.commission).values([
    { ...credit, id: "earn", amountMinor: 1000n }, { ...credit, id: "legacy", programId: "second", amountMinor: -50n },
    { ...credit, id: "free", amountMinor: 0n }, { ...credit, id: "coupon", amountMinor: 1000n, type: "discount" },
    { ...credit, id: "old", amountMinor: 500n, disbursedAt: new Date() },
    { ...credit, id: "pending", amountMinor: 600n, initialStatus: "pending_disbursal" },
    { ...credit, id: "bad", amountMinor: 700n, initialStatus: "rejected" },
    { ...credit, id: "large", currency: "USD", amountMinor: 9007199254740993n },
  ]);
  vi.stubEnv("PAYOUT_MANUAL_EXECUTION_NAMESPACE", "test");
  try {
    for (const amountMinor of ["300", "200"]) {
      const { id } = await db.transaction(tx => requestPayout(tx, userId, { ...request, idempotencyKey: amountMinor, amountMinor }));
      await db.transaction(tx => claimPayout(tx, actor, { projectId, id }));
      if (amountMinor === "300") await db.transaction(tx => completePayout(tx, actor, { projectId, id, amountMinor,
        currency: "RUB", completedAt: new Date().toISOString(), idempotencyKey: "paid", externalReference: "external",
        paymentAndNoRefundVerified: true }));
    }
  } finally { vi.unstubAllEnvs(); }
  const rub = () => db.transaction(tx => wallet(tx, projectId, participantId, "RUB"));
  expect(await rub()).toEqual({ eligibleMinor: 950n, reservedMinor: 200n, completedMinor: 300n, availableMinor: 450n });
  expect((await db.transaction(tx => wallet(tx, projectId, participantId, "USD"))).availableMinor).toBe(9007199254740993n);
  const { balances } = await db.transaction(tx => ownerWallet(tx, userId, { projectId }));
  expect(balances.map(({ currency, availableMinor }) => [currency, availableMinor])).toEqual([
    ["USD", 9007199254740993n], ["EUR", 0n], ["GBP", 0n], ["RUB", 450n],
  ]);
  expect((await db.transaction(tx => wallet(tx, world.p3.projectId, participantId, "RUB"))).availableMinor).toBe(0n);
  const race = await Promise.allSettled([
    db.transaction(tx => requestPayout(tx, userId, { ...request, amountMinor: "450" })),
    db.transaction(tx => decideCommission(tx, actor, { projectId, id: "earn", status: "rejected" })),
  ]);
  expect(race.map(r => r.status)).toEqual(["fulfilled", "rejected"]);
  expect((await rub()).availableMinor).toBe(0n);
  await expect(db.transaction(tx => decideCommission(tx, actor, { projectId, id: "old", status: "rejected" })))
    .rejects.toMatchObject({ code: "conflict" });
});

it("linkedDiscount: an original classic discount remains deliverable once after moving to server tracking", async () => {
  const { db, projectId, programId, credit, participantId, actor, other } = await settlementFixture();
  await db.insert(p.eventDefinition).values({ id: "signup", name: "Signup", type: "signup" });
  await db.insert(p.event).values({ id: "event", projectId, programId, participantId, definitionId: "signup", mode: "classic",
    profile: "partner", transport: "web", outcome: "processed", ruleSnapshot: { revision: 1, rules: [] } });
  const metadata = { couponCode: "REF-TEST01" };
  await db.insert(p.commission).values([
    { ...credit, id: "cash", eventId: "event", amountMinor: 325n },
    { ...credit, id: "discount", eventId: "event", type: "discount", amountMinor: 1000n, metadata },
  ]);
  await db.update(p.program).set({ serverTracking: true, mode: "frozen", revision: 2 }).where(eq(p.program.id, programId));
  const view = (id: string) => db.transaction(tx => commissionResult(tx, { projectId, id }));
  expect((await view("cash")).payoutManaged).toBe(true);
  expect((await view("discount")).payoutManaged).toBe(false);
  await expect(db.transaction(tx => disburseLegacy(tx, actor, { projectId, id: "cash" }))).rejects.toMatchObject({ code: "forbidden" });
  const results = await Promise.allSettled([actor, other].map(user => db.transaction(tx =>
    disburseLegacy(tx, user, { projectId, id: "discount" }))));
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(await view("discount")).toMatchObject({ status: "disbursed", disbursedAt: expect.any(String) });
  expect((await db.transaction(tx => wallet(tx, projectId, participantId, "RUB"))).availableMinor).toBe(325n);
  expect(await db.select({ metadata: p.commission.metadata }).from(p.commission).where(eq(p.commission.id, "discount"))).toEqual([{ metadata }]);
  expect(await db.select().from(s.payout)).toEqual([]);
  expect(await db.select().from(schema.rewardFulfillment)).toEqual([]);
});

it("rechecks ownership after the participant lock and never directly pays unapproved or first-only cash", async () => {
  const { db, world, projectId, programId, credit, actor } = await settlementFixture();
  const participantId = world.p1.refereeParticipantId;
  await db.insert(p.eventDefinition).values({ id: "signup", name: "Signup", type: "signup" });
  await db.insert(p.event).values({ id: "event", projectId, programId, participantId, definitionId: "signup", mode: "classic",
    profile: "partner", transport: "web", outcome: "processed", ruleSnapshot: { revision: 1, rules: [] } });
  const cash = { ...credit, participantId, eventId: "event", amountMinor: 100n };
  await db.insert(p.commission).values([{ ...cash, id: "pay" }, { ...cash, id: "race" },
    { ...cash, id: "pending", initialStatus: "pending_disbursal" }, { ...cash, id: "bad", initialStatus: "rejected" }]);
  const pay = (id: string) => db.transaction(tx => disburseLegacy(tx, actor, { projectId, id }));
  for (const id of ["pending", "bad"]) await expect(pay(id)).rejects.toMatchObject({ code: "conflict" });
  await pay("pay");
  await expect(pay("pay")).rejects.toMatchObject({ code: "conflict" });
  await db.update(p.program).set({ config: { rewardConfig: { firstPaidOnly: true } }, revision: 2 }).where(eq(p.program.id, programId));
  await expect(pay("race")).rejects.toMatchObject({ code: "forbidden" });
  await db.update(p.program).set({ config: {}, revision: 3 }).where(eq(p.program.id, programId));
  const gate = hold(db, async tx => {
    await lockProgramParticipant(tx, projectId, participantId);
    await tx.insert(p.owner).values({ projectId, participantId, userId: world.users.ownerB.userId, verifiedBy: actor.id, evidence: "attested" });
  });
  const pid = await gate.pid;
  const result = expect(pay("race")).rejects.toMatchObject({ code: "forbidden" });
  try { await expect.poll(() => waitingFor(db, pid)).toHaveLength(1); } finally { await gate.release(); }
  await result;
});

it.each(["pending_disbursal", "approved"])("retains signed USD debt and refuses withdrawal from %s history", async initialStatus => {
  const { db, projectId, participantId, credit, actor, request, userId } = await settlementFixture();
  const id = "signed";
  await db.insert(p.commission).values({ ...credit, id, amountMinor: -125n, currency: "USD", initialStatus });
  const debt = { eligibleMinor: -125n, availableMinor: -125n, reservedMinor: 0n, completedMinor: 0n };
  const decide = (status: "pending_disbursal" | "approved" | "rejected") =>
    db.transaction(tx => decideCommission(tx, actor, { projectId, id, status }));
  for (const status of ["approved", "pending_disbursal", "approved", "rejected", "approved"] as const) {
    await decide(status);
    await decide(status);
    const balance = status === "approved" ? debt : { ...debt, eligibleMinor: 0n, availableMinor: 0n };
    expect(await db.transaction(tx => wallet(tx, projectId, participantId, "USD"))).toEqual(balance);
    const portal = await db.transaction(tx => ownerWallet(tx, userId, { projectId }));
    expect(portal.balances.find(row => row.currency === "USD")).toMatchObject(balance);
    expect(await db.transaction(tx => ownerCommissions(tx, userId, { projectId }))).toMatchObject({
      items: [{ id, status, currency: "USD", originalMinor: -125n, netMinor: -125n }], nextCursor: null,
    });
  }
  expect(await db.$count(s.commissionDecision)).toBe(initialStatus === "approved" ? 4 : 5);
  await expect(db.transaction(tx => requestPayout(tx, userId, { ...request, amountMinor: "1", currency: "USD" })))
    .rejects.toMatchObject({ code: "conflict" });
  expect(await db.select().from(s.payout)).toEqual([]);
});

it.each(["reserved", "completed"])("subtracts %s cash once even when later earnings become debt", async stage => {
  const { db, projectId, participantId, credit, request, userId, actor, world } = await settlementFixture();
  const max = 9223372036854775807n;
  await db.insert(p.commission).values([
    { ...credit, id: "original", amountMinor: max },
    { ...credit, id: "paid", amountMinor: 101n, initialStatus: "disbursed" },
    { ...credit, id: "other", amountMinor: 101n, participantId: world.p1.refereeParticipantId },
  ]);
  const amountMinor = "101";
  const { id } = await db.transaction(tx => requestPayout(tx, userId, { ...request, amountMinor }));
  if (stage === "completed") {
    vi.stubEnv("PAYOUT_MANUAL_EXECUTION_NAMESPACE", "test");
    try {
      await db.transaction(tx => claimPayout(tx, actor, { projectId, id }));
      await db.transaction(tx => completePayout(tx, actor, { projectId, id, amountMinor,
        currency: "RUB", completedAt: new Date().toISOString(), idempotencyKey: "paid", externalReference: "external",
        paymentAndNoRefundVerified: true }));
    } finally { vi.unstubAllEnvs(); }
  }
  const balance = () => db.transaction(tx => wallet(tx, projectId, participantId, "RUB"));
  expect((await balance()).availableMinor).toBe(9223372036854775706n);
  await db.insert(p.commission).values({ ...credit, id: "debit", amountMinor: 71n - max });
  expect(await balance()).toEqual({ eligibleMinor: 71n, reservedMinor: stage === "reserved" ? 101n : 0n,
    completedMinor: stage === "completed" ? 101n : 0n, availableMinor: -30n });
  await db.insert(p.commission).values({ ...credit, id: "cancel", amountMinor: -71n });
  expect((await balance()).availableMinor).toBe(-101n);
});

it("a credit committed during the portal read appears in both balances and categories only on refresh", async () => {
  const { db, userId, projectId, credit } = await settlementFixture();
  const read = () => Effect.runPromise(portalOperation(userId, "wallet", { projectId }).pipe(
    Effect.provideService(Database, db),
  ));
  // Verification starts the snapshot. Pause the next SELECT until the credit commits.
  const gate = hold(db, async tx => {
    await tx.execute(sql`lock table ${p.owner} in access exclusive mode`);
    await tx.insert(p.commission).values({ ...credit, id: "posted", amountMinor: 501n });
  });
  const pid = await gate.pid;
  const pending = read();
  try { await expect.poll(() => waitingFor(db, pid)).toHaveLength(1); } finally { await gate.release(); }
  const first = await pending;
  expect(first.balances.find(row => row.currency === "RUB")?.availableMinor).toBe(0n);
  expect(first.categories).toEqual([]);
  const next = await read();
  expect(next.balances.find(row => row.currency === "RUB")?.availableMinor).toBe(501n);
  expect(next.categories).toMatchObject([{ currency: "RUB", netMinor: 501n }]);
});
