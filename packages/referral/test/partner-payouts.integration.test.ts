import { partnerSchema as p, schema, settlementSchema as s } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { claimPayout, completePayout, rejectPayout, requestPayout } from "../src/partner/payouts.js";
import { adjustPartnerPurchase } from "../src/partner/adjustment-posting.js";
import { createWebhookEndpoint, voidReward } from "../src/index.js";
import { partnerOffer } from "../src/partner/offer.js";
import { decideCommission, lockWallet, wallet, walletStatement } from "../src/partner/settlement.js";
import { hold, waitingFor } from "./helpers.js";
import { adjustmentFixture } from "./partner-adjustment-fixture.js";
import { settlementAccount, settlementFixture } from "./partner-settlement-fixture.js";

const namespace = "PAYOUT_MANUAL_EXECUTION_NAMESPACE";
afterEach(() => { vi.unstubAllEnvs(); });

it("oneTransfer: competing operators cannot repeat, erase or release an uncertain payment", async () => {
  const { db, world, projectId, participantId, userId, request, credit, actor, other, reconnect } = await settlementFixture();
  await db.insert(p.commission).values({ ...credit, id: "earned", amountMinor: 100n });
  const gate = hold(db, tx => lockWallet(tx, { projectId, participantId, currency: "RUB" }));
  const pid = await gate.pid;
  const requests = Promise.allSettled(["a", "b"].map(idempotencyKey => db.transaction(tx =>
    requestPayout(tx, userId, { ...request, idempotencyKey }))));
  try { await expect.poll(() => waitingFor(db, pid)).toHaveLength(2); } finally { await gate.release(); }
  const results = await requests;
  const accepted = results.filter(r => r.status === "fulfilled");
  const requestsKey = results[0]!.status === "fulfilled" ? "a" : "b";
  expect(accepted).toHaveLength(1);
  const first = accepted[0]!.value;
  const input = { projectId, id: first.id };
  expect(first).not.toHaveProperty("recipient");
  vi.stubEnv(namespace, "  ");
  await expect(db.transaction(tx => claimPayout(tx, actor, input))).rejects.toMatchObject({ code: "unavailable" });
  expect(await db.select().from(s.payoutAction)).toHaveLength(1);
  vi.stubEnv(namespace, "bank-one");
  const claims = await Promise.allSettled([actor, other].map(user => db.transaction(tx => claimPayout(tx, user, input))));
  const assigned = claims.filter(r => r.status === "fulfilled");
  expect(assigned).toHaveLength(1);
  expect(assigned[0]!.value.recipient).toEqual(request.recipient);
  const retry = await db.transaction(tx => requestPayout(tx, userId, {
    ...request, idempotencyKey: requestsKey,
  }));
  expect(retry).toMatchObject({ id: first.id, assignedTo: null });
  expect(retry).not.toHaveProperty("recipient");
  const [executor, stranger] = assigned[0]!.value.assignedTo === actor.id ? [actor, other] as const : [other, actor] as const;
  const restarted = reconnect();
  expect(await restarted.transaction(tx => claimPayout(tx, executor, input))).toEqual(assigned[0]!.value);
  vi.stubEnv(namespace, "bank-two");
  await expect(db.transaction(tx => claimPayout(tx, executor, input))).rejects.toMatchObject({ code: "conflict" });
  const reject = { ...input, reason: "operator timeout", transferNotExecutedVerified: false };
  await expect(db.transaction(tx => rejectPayout(tx, executor, reject))).rejects.toMatchObject({ code: "conflict" });
  await expect(db.transaction(tx => rejectPayout(tx, stranger, { ...reject, transferNotExecutedVerified: true })))
    .rejects.toMatchObject({ code: "conflict" });
  const done = { ...input, currency: request.currency, amountMinor: "100", completedAt: new Date().toISOString(),
    idempotencyKey: "confirmation", externalReference: "  transfer  ", paymentAndNoRefundVerified: true as const };
  await expect(db.transaction(tx => completePayout(tx, stranger, done))).rejects.toMatchObject({ code: "conflict" });
  for (const change of [{ amountMinor: "99" }, { currency: "USD" as const }, { completedAt: "2000-01-01T00:00:00Z" },
    { completedAt: "2999-01-01T00:00:00Z" }]) await expect(db.transaction(tx => completePayout(tx, executor, { ...done, ...change })))
    .rejects.toMatchObject({ code: expect.stringMatching(/invalid|conflict/) });
  const before = await db.transaction(tx => wallet(tx, projectId, participantId, "RUB"));
  expect(before.reservedMinor).toBe(100n);
  await db.transaction(tx => completePayout(tx, executor, done));
  expect(await restarted.transaction(tx => completePayout(tx, executor, { ...done, externalReference: "transfer" })))
    .toMatchObject({ id: first.id, status: "completed" });
  for (const change of [{ externalReference: "other" }, { idempotencyKey: "other" }, { completedAt: first.createdAt === done.completedAt
    ? "2001-01-01T00:00:00Z" : first.createdAt }]) await expect(db.transaction(tx => completePayout(tx, executor, { ...done, ...change })))
    .rejects.toMatchObject({ code: expect.stringMatching(/invalid|conflict/) });
  expect(await db.transaction(tx => wallet(tx, projectId, participantId, "RUB"))).toMatchObject({
    availableMinor: before.availableMinor, completedMinor: 100n, reservedMinor: 0n,
  });
  expect(await db.select().from(s.payoutAction)).toHaveLength(3);
  const sibling = await settlementAccount(db, world.p2, userId);
  await db.insert(p.commission).values({ ...sibling.credit, id: "sibling", amountMinor: 100n });
  const second = await db.transaction(tx => requestPayout(tx, userId, sibling.request));
  const target = { projectId: sibling.projectId, id: second.id };
  await expect(db.transaction(tx => claimPayout(tx, executor, { ...input, id: second.id }))).rejects.toMatchObject({ code: "not_found" });
  vi.stubEnv(namespace, "bank-one");
  await db.transaction(tx => claimPayout(tx, executor, target));
  await expect(db.transaction(tx => completePayout(tx, executor, { ...done, ...target, completedAt: new Date().toISOString() })))
    .rejects.toMatchObject({ code: "conflict" });
  const terminal = await Promise.allSettled([
    db.transaction(tx => rejectPayout(tx, executor, { ...reject, ...target, transferNotExecutedVerified: true })),
    db.transaction(tx => completePayout(tx, executor, { ...done, ...target, externalReference: "second", completedAt: new Date().toISOString() })),
  ]);
  expect(terminal.filter(r => r.status === "fulfilled")).toHaveLength(1);
});

it("one request key across currencies: retry checks original recipient before balance and a revoked assignee cannot settle", async () => {
  const { db, world, projectId, participantId, userId, credit, request, actor, other } = await settlementFixture();
  await db.insert(p.commission).values(["RUB", "USD"].map(currency => ({ ...credit, id: currency, amountMinor: 100n, currency })));
  const choices = [request, { ...request, currency: "USD" as const }];
  const results = await Promise.allSettled(choices.map(input => db.transaction(tx => requestPayout(tx, userId, input))));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
  const first = choices[results.findIndex(r => r.status === "fulfilled")]!;
  const repeat = await db.transaction(tx => requestPayout(tx, userId, first));
  const input = { projectId, id: repeat.id };
  for (const change of [{ amountMinor: "1" }, { recipient: { ...first.recipient, name: "changed" } },
    { recipient: { ...first.recipient, details: "changed" } }])
    await expect(db.transaction(tx => requestPayout(tx, userId, { ...first, ...change }))).rejects.toMatchObject({ code: "conflict" });
  await expect(db.transaction(tx => requestPayout(tx, actor.id, first))).rejects.toMatchObject({ code: "not_found" });
  const changed = { ...choices.find(choice => choice !== first)!, idempotencyKey: "two", recipient: { ...first.recipient, details: "new" } };
  const second = await db.transaction(tx => requestPayout(tx, userId, changed));
  await db.transaction(tx => rejectPayout(tx, actor, { projectId, id: second.id, reason: "cancelled", transferNotExecutedVerified: false }));
  expect((await db.transaction(tx => wallet(tx, projectId, participantId, changed.currency))).availableMinor).toBe(100n);
  expect((await db.transaction(tx => requestPayout(tx, userId, first))).id).toBe(repeat.id);
  expect(await db.select().from(s.payoutRecipient)).toMatchObject([{ recipient: changed.recipient }]);
  vi.stubEnv(namespace, "test");
  expect((await db.transaction(tx => claimPayout(tx, actor, input))).recipient).toEqual(first.recipient);
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.id, world.users.adminA.memberId));
  await expect(db.transaction(tx => rejectPayout(tx, actor, { ...input, reason: "cancelled", transferNotExecutedVerified: true })))
    .rejects.toMatchObject({ code: "forbidden" });
  await expect(db.transaction(tx => claimPayout(tx, other, input))).rejects.toMatchObject({ code: "conflict" });
  expect((await db.transaction(tx => wallet(tx, projectId, participantId, first.currency))).reservedMinor).toBe(100n);
});

it("postPaymentDebt: a late proof survives a refund, with separate program exposure until restoration", async () => {
  const { db, world, userId, request } = await settlementFixture();
  const f = await adjustmentFixture(db, world, "debt");
  const { projectId } = f;
  const admin = { kind: "user" as const, id: f.key.issuedBy, workspaceId: f.key.grant.workspaceId };
  const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
  const { reservationId } = await run(partnerOffer(f.key, "reserve", f.request));
  await run(partnerOffer(f.key, "bind", f.bind(reservationId, "1000")));
  const receipt = await run(partnerOffer(f.key, "settle", f.settle(reservationId, "1000")));
  const { id: commissionId, participantId } = receipt.purchase!.rewards[0]!;
  await db.transaction(tx => decideCommission(tx, admin, { projectId, id: commissionId, status: "approved" }));
  vi.stubEnv(namespace, "bank");
  const { id } = await db.transaction(tx => requestPayout(tx, userId, { ...request, projectId }));
  const target = { projectId, id };
  await db.transaction(tx => claimPayout(tx, admin, target));
  const proof = { ...target, completedAt: new Date().toISOString(), currency: request.currency, amountMinor: "100",
    paymentAndNoRefundVerified: true as const, idempotencyKey: "confirmed", externalReference: "payment" };
  const debit = { ...f.debit, amountMinor: "1000" };
  await run(adjustPartnerPurchase(f.adjuster, debit));
  await db.transaction(tx => completePayout(tx, admin, proof));
  const statement = () => db.transaction(tx => walletStatement(tx, projectId, participantId, "RUB"));
  expect(await statement()).toMatchObject({ eligibleMinor: 0n, reservedMinor: 0n, completedMinor: 100n, availableMinor: -100n });
  await db.insert(p.program).values({ id: "another", projectId, name: "Separate agreement", templateId: "double-sided",
    mode: "classic", status: "active" });
  await db.insert(p.commission).values({ projectId, programId: "another", participantId, type: "cash", initialStatus: "approved",
    id: "earnings", currency: "RUB", amountMinor: 100n });
  expect(await statement()).toMatchObject({ availableMinor: 0n, setoffHold: true, programs: [
    { programId: "another", eligibleMinor: 100n, adjustedMinor: 0n },
    { programId: f.programId, eligibleMinor: 0n, adjustedMinor: -100n },
  ] });
  await db.insert(p.commission).values({ projectId, programId: "another", participantId, type: "cash", initialStatus: "approved",
    id: "extra", currency: "RUB", amountMinor: 1n });
  const next = { ...request, projectId, amountMinor: "1", idempotencyKey: "next" };
  await expect(db.transaction(tx => requestPayout(tx, userId, next))).rejects.toMatchObject({ code: "conflict" });
  const decide = (status: "rejected" | "approved") => db.transaction(tx =>
    decideCommission(tx, admin, { projectId, id: commissionId, status }));
  await decide("rejected");
  expect(await statement()).toMatchObject({ availableMinor: 1n, setoffHold: true });
  await expect(db.transaction(tx => requestPayout(tx, userId, next))).rejects.toMatchObject({ code: "conflict" });
  await run(adjustPartnerPurchase(f.adjuster, { ...f.restore, amountMinor: "1000", reversesExternalOperationId: debit.externalOperationId }));
  expect(await statement()).toMatchObject({ availableMinor: 1n, setoffHold: false });
  await decide("approved");
  expect(await statement()).toMatchObject({ availableMinor: 101n, setoffHold: false });
  const reserved = await db.transaction(tx => requestPayout(tx, userId, next));
  await run(adjustPartnerPurchase(f.adjuster, { ...f.other, amountMinor: "1001" }));
  expect(await statement()).toMatchObject({ reviewHold: true, reservedMinor: 1n });
  await expect(db.transaction(tx => claimPayout(tx, admin, { projectId, id: reserved.id }))).rejects.toMatchObject({ code: "conflict" });
});

it("reserves 60 of 100 once, settles only that amount and releases a separate unexecuted 40", async () => {
  const { db, projectId, participantId, userId, request, credit, actor, other } = await settlementFixture();
  await db.insert(p.commission).values({ ...credit, id: "earned", amountMinor: 100n });
  const read = () => db.transaction(tx => wallet(tx, projectId, participantId, "RUB"));
  const reserve = (idempotencyKey: string, amountMinor = "60", recipient = request.recipient) =>
    db.transaction(tx => requestPayout(tx, userId, { ...request, idempotencyKey, amountMinor, recipient }));
  await expect(reserve("a", "60", { ...request.recipient, details: "" })).rejects.toMatchObject({ code: "invalid" });
  expect(await db.select().from(s.payout)).toEqual([]);
  const race = await Promise.allSettled([reserve("a"), reserve("b")]);
  expect(race.filter(r => r.status === "rejected")).toMatchObject([{ reason: { code: "conflict" } }]);
  const key = race[0]!.status === "fulfilled" ? "a" : "b";
  const first = await reserve(key);
  expect(race.filter(r => r.status === "fulfilled")).toEqual([{ status: "fulfilled", value: first }]);
  const recipient = { name: "Second owner account", details: "New synthetic destination" };
  await expect(reserve(key, "60", recipient)).rejects.toMatchObject({ code: "conflict" });
  await expect(reserve(key, "61")).rejects.toMatchObject({ code: "conflict" });
  const held = { eligibleMinor: 100n, reservedMinor: 60n, completedMinor: 0n, availableMinor: 40n };
  expect(await read()).toEqual(held);
  vi.stubEnv(namespace, "partial");
  const target = { projectId, id: first.id };
  const claims = await Promise.allSettled([actor, other].map(user => db.transaction(tx => claimPayout(tx, user, target))));
  expect(claims.filter(r => r.status === "fulfilled")).toMatchObject([{ value: {
    id: first.id, amountMinor: "60", status: "processing", recipient: request.recipient,
  } }]);
  const executor = claims[0]!.status === "fulfilled" ? actor : other;
  const cancel = { ...target, reason: "Unknown outcome", transferNotExecutedVerified: false };
  await expect(db.transaction(tx => rejectPayout(tx, executor, cancel))).rejects.toMatchObject({ code: "conflict" });
  const done = { ...target, amountMinor: "60", currency: request.currency, idempotencyKey: "paid",
    externalReference: "transfer", completedAt: new Date().toISOString(), paymentAndNoRefundVerified: true as const };
  await expect(db.transaction(tx => completePayout(tx, executor, { ...done, amountMinor: "61" }))).rejects.toMatchObject({ code: "conflict" });
  expect(await read()).toEqual(held);
  const completed = await db.transaction(tx => completePayout(tx, executor, done));
  expect(completed).toMatchObject({ id: first.id, status: "completed" });
  expect(await db.transaction(tx => completePayout(tx, executor, done))).toEqual(completed);
  await expect(db.transaction(tx => completePayout(tx, executor, { ...done, externalReference: "different" })))
    .rejects.toMatchObject({ code: "conflict" });
  const paid = { ...held, reservedMinor: 0n, completedMinor: 60n };
  expect(await read()).toEqual(paid);
  expect(await db.select().from(s.commissionNet)).toMatchObject([{ id: "earned", status: "approved" }]);
  const second = await reserve("next", "40", recipient);
  expect((await read()).availableMinor).toBe(0n);
  await db.transaction(tx => rejectPayout(tx, actor, { ...cancel, id: second.id, reason: "Cancelled before transfer" }));
  expect(await read()).toEqual(paid);
  expect(await db.select().from(s.payoutRecipient)).toMatchObject([{ recipient }]);
  await expect(db.delete(s.payout).where(eq(s.payout.id, first.id))).rejects.toMatchObject({ cause: { code: "23514" } });
  expect(await db.select().from(s.payout).orderBy(s.payout.amountMinor)).toMatchObject([
    { id: second.id, recipient, status: "rejected" }, { id: first.id, recipient: request.recipient, status: "completed" },
  ]);
});

it("keeps requested, processing, completed and rejected transfers in four independent wallets", async () => {
  const { db, world, projectId, participantId, userId, request, credit, actor } = await settlementFixture();
  const usd = { ...credit, currency: "USD" };
  await db.insert(p.commission).values([
    { ...usd, id: "large", amountMinor: 12345n }, { ...usd, id: "small", amountMinor: 55n },
    { ...usd, id: "pending", initialStatus: "pending_disbursal", amountMinor: 70000n },
    { ...usd, id: "rejected", initialStatus: "rejected", amountMinor: 80000n },
    { ...usd, id: "paid", initialStatus: "disbursed", disbursedAt: new Date(), amountMinor: 90000n },
    { ...usd, id: "dated", disbursedAt: new Date(), amountMinor: 95000n },
    { ...usd, id: "coupon", type: "discount", amountMinor: 60000n },
    { ...usd, id: "another", participantId: world.p1.refereeParticipantId, amountMinor: 50000n },
    { ...credit, id: "eur", currency: "EUR", amountMinor: 2001n },
    { ...credit, id: "rub", amountMinor: 999n }, { ...credit, id: "gbp", currency: "GBP", amountMinor: 1n },
  ]);
  vi.stubEnv(namespace, "currencies");
  const reserve = (currency: "USD" | "EUR" | "RUB" | "GBP", amountMinor: string) =>
    db.transaction(tx => requestPayout(tx, userId, { ...request, idempotencyKey: `${currency}-${amountMinor}`, amountMinor, currency }));
  await reserve("USD", "60");
  const eur = await reserve("EUR", "50");
  await db.transaction(tx => claimPayout(tx, actor, { projectId, id: eur.id }));
  const rub = await reserve("RUB", "40");
  await db.transaction(tx => claimPayout(tx, actor, { projectId, id: rub.id }));
  await db.transaction(tx => completePayout(tx, actor, { projectId, id: rub.id, currency: "RUB", amountMinor: "40",
    completedAt: new Date().toISOString(), idempotencyKey: "paid", externalReference: "transfer", paymentAndNoRefundVerified: true }));
  const gbp = await reserve("GBP", "1");
  await db.transaction(tx => rejectPayout(tx, actor, { projectId, id: gbp.id, reason: "Cancelled", transferNotExecutedVerified: false }));
  await expect(reserve("GBP", "2")).rejects.toMatchObject({ code: "conflict" });
  for (const [currency, eligibleMinor, reservedMinor, completedMinor, availableMinor] of [
    ["USD", 12400n, 60n, 0n, 12340n], ["EUR", 2001n, 50n, 0n, 1951n],
    ["RUB", 999n, 0n, 40n, 959n], ["GBP", 1n, 0n, 0n, 1n],
  ] as const) expect(await db.transaction(tx => wallet(tx, projectId, participantId, currency)))
    .toEqual({ eligibleMinor, reservedMinor, completedMinor, availableMinor });
  expect(await db.$count(s.payout)).toBe(4);
});

it("keeps a confirmed 101 payment after partial refunds and restoration, outside native void and delivery", async () => {
  const { db, world, userId, request } = await settlementFixture();
  const f = await adjustmentFixture(db, world, "partial");
  const { projectId } = f;
  const admin = { kind: "user" as const, id: f.key.issuedBy, workspaceId: f.key.grant.workspaceId };
  const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
  const origin = "https://receiver.example.test";
  await run(createWebhookEndpoint(admin, { projectId, url: `${origin}/native`,
    eventTypes: ["reward.earned", "reward.fulfilled", "reward.voided"] },
  { allowedOrigins: new Set([origin]), allowPrivateTargets: false }));
  const { reservationId } = await run(partnerOffer(f.key, "reserve", f.request));
  await run(partnerOffer(f.key, "bind", f.bind(reservationId, "1010")));
  const input = f.settle(reservationId, "1010");
  const receipt = await run(partnerOffer(f.key, "settle", input));
  const { id: commissionId, participantId } = receipt.purchase!.rewards[0]!;
  await db.transaction(tx => decideCommission(tx, admin, { projectId, id: commissionId, status: "approved" }));
  vi.stubEnv(namespace, "bank");
  const { id } = await db.transaction(tx => requestPayout(tx, userId, { ...request, projectId, amountMinor: "101" }));
  const target = { projectId, id };
  await db.transaction(tx => claimPayout(tx, admin, target));
  await db.transaction(tx => completePayout(tx, admin, { ...target, completedAt: new Date().toISOString(),
    currency: request.currency, amountMinor: "101", paymentAndNoRefundVerified: true,
    idempotencyKey: "confirmed", externalReference: "payment" }));
  const balance = () => db.transaction(tx => wallet(tx, projectId, participantId, request.currency));
  expect(await balance()).toMatchObject({ eligibleMinor: 101n, completedMinor: 101n, availableMinor: 0n });
  for (const [body, eligibleMinor] of [[f.debit, 71n], [f.other, 51n], [f.restore, 71n]] as const) {
    await run(adjustPartnerPurchase(f.adjuster, body));
    expect(await balance()).toMatchObject({ eligibleMinor, reservedMinor: 0n, completedMinor: 101n, availableMinor: eligibleMinor - 101n });
  }
  expect(await run(Effect.flip(voidReward(admin, { projectId, rewardId: commissionId, operationKey: "forbidden",
    reasonCode: "fraud", reason: "Wrong ledger" })))).toMatchObject({ code: "not_found" });
  expect(await run(partnerOffer(f.key, "settle", input))).toEqual({ ...receipt, duplicate: true });
  expect(await balance()).toMatchObject({ availableMinor: -30n });
  expect(await db.$count(schema.rewardVoid, eq(schema.rewardVoid.projectId, projectId))).toBe(0);
  expect(await db.$count(schema.rewardFulfillment, eq(schema.rewardFulfillment.projectId, projectId))).toBe(0);
  const events = await db.select({ type: schema.webhookEvent.type }).from(schema.webhookEvent)
    .where(eq(schema.webhookEvent.projectId, projectId));
  expect(events.filter(event => event.type.startsWith("reward."))).toEqual([]);
  expect(await db.$count(schema.webhookDelivery, eq(schema.webhookDelivery.projectId, projectId))).toBe(0);
});
