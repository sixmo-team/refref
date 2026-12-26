import { partnerSchema as p, schema, settlementSchema as s } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { claimPayout, completePayout, rejectPayout, requestPayout } from "../src/partner/payouts.js";
import { adjustPartnerPurchase } from "../src/partner/adjustment-posting.js";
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
