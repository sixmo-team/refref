import type { ConsoleRequest } from "@refref/api-contracts/apps/v1";
import { type FrozenPurchase } from "@refref/api-contracts/v1";
import { partnerSchema as p, schema, settlementSchema as s, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import type { PartnerKey } from "@refref/types";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, createWorkspaceProject, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { acceptClassic, adjustPartnerPurchase, archivePartnerProgram, createPartnerProgram, createPartnerRule, enrollPartnerReferrer,
  getPartnerProgram, recordMinorPurchase, resolveReferralCode, reviewEconomics, savePartnerProgram,
  partnerSettings, publishPartnerTerms, setPartnerCodeActive } from "../src/index.js";
import { apiSource, type Principal, type ReferralError } from "../src/service.js";
import { buyerFor } from "../src/partner/checkout.js";
import { definitionId } from "../src/partner/events.js";
import { currentTermsId, partnerTermsFingerprint } from "../src/partner/membership.js";
import { lockOrder } from "../src/partner/order.js";
import { hold, waitingFor } from "./helpers.js";

let cluster: Awaited<ReturnType<typeof startPostgres>>, world: TenantWorld, db: DBType;
beforeAll(async () => {
  cluster = await startPostgres();
  const sql = await migratedDatabase(cluster, "checkout");
  world = await createTenantWorld(sql);
  db = drizzle(sql, { schema });
}, 60_000);
afterAll(async () => { await cluster?.close(); });
const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
const result = (op: Effect.Effect<unknown, ReferralError, Database>) =>
  run(op.pipe(Effect.match({ onFailure: e => e.code, onSuccess: () => "success" })));

async function salesProject(key: string, group = false) {
  const { workspaceId, projectId } = await createWorkspaceProject(db.$client, key);
  const actor = { workspaceId, id: world.users.ownerA.userId, kind: "user" as const };
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: actor.id, role: "owner" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: group ? "group" : "individual" });
  return { projectId, actor };
}

async function setup(key: string, group = false, discountOnly = false) {
  const shop = await salesProject(key, group);
  const { projectId, actor } = shop;
  const { key: credential, active, scope, owner, quote } = await campaign(shop, {
    firstPaidOnly: true, currency: "USD", ...(discountOnly ? {
      basis: null, discount: { valueType: "fixed", value: 1, currency: "USD" },
    } : {
      basis: "payable_amount", cash: { valueType: "percentage", value: 2.5, currency: "USD" }, bonus: true,
    }),
  });
  const body = await quote("buyer", "same-order", discountOnly
    ? { baseAmountMinor: 201, discountAmountMinor: 100, payableAmountMinor: 101, buyerDiscountApplicable: true }
    : { baseAmountMinor: 101, discountAmountMinor: 0, payableAmountMinor: 101, buyerDiscountApplicable: false });
  const purchase = (value: FrozenPurchase) => recordMinorPurchase(credential, value);
  const counted = async () => ({ purchases: await db.$count(p.purchase, eq(p.purchase.projectId, projectId)),
    claims: await db.$count(p.firstClaim, eq(p.firstClaim.projectId, projectId)),
    commissions: await db.$count(p.commission, eq(p.commission.projectId, projectId)),
    referrals: await db.$count(p.referral, eq(p.referral.projectId, projectId)) });
  return { body, credential, active, actor, scope, owner, purchase, counted };
}

it("commitThenLostResponse: concurrent callbacks preserve one receipt and the exact stack after archive", async () => {
  const { actor, active, body, purchase, scope, counted, credential } = await setup("lost", true);
  const legacy: PartnerKey = { ...credential, grant: { ...credential.grant, actions: ["classic"], programId: null } };
  const signup = () => acceptClassic(legacy, "partner", "signup", { productId: scope.projectId,
    timestamp: body.timestamp, payload: { userId: body.payload.userId } });
  expect(await result(signup())).toBe("forbidden");
  expect(await db.$count(schema.participant, and(eq(schema.participant.projectId, scope.projectId),
    eq(schema.participant.externalId, body.payload.userId)))).toBe(0);
  const receipts = await Promise.all([run(purchase(body)), run(purchase(body))]);
  const first = receipts.find(r => !r.duplicate)!;
  expect(first.rewards.map(r => r.amountMinor)).toEqual([3, 2]);
  expect(await result(signup())).toBe("success");
  expect(first.rewardIds).toEqual(first.rewards.map(r => r.id));
  expect(receipts.find(r => r.duplicate)).toEqual({ ...first, duplicate: true });
  await run(archivePartnerProgram(actor, { ...scope, revision: active.revision }));
  const retry = structuredClone(body);
  retry.payload.customer.email = "later@example.test";
  expect(await run(purchase(retry))).toEqual({ ...first, duplicate: true });
  const changedTime = structuredClone(retry);
  changedTime.timestamp = retry.timestamp.replace("Z", "001Z");
  changedTime.payload.customer.email = "not-saved@example.test";
  expect(await result(purchase(changedTime))).toBe("conflict");
  const [buyer] = await db.select().from(schema.participant).where(eq(schema.participant.id, first.participantId));
  expect(buyer).toMatchObject({ kind: "group", email: "later@example.test" });
  expect(await db.$count(p.identity, and(eq(p.identity.participantId, first.participantId), eq(p.identity.origin, "tenant")))).toBe(1);
  expect(await counted()).toEqual({ purchases: 1, claims: 1, commissions: 2, referrals: 1 });
});

it.each([false, true])("previouslyPaidAck: preserve F decisions but reject repricing (%s)", async (drift) => {
  const key = drift ? "reprice" : "delivered";
  const { actor, body, purchase, scope, counted, active } = await setup(key, true);
  const { projectId } = scope;
  const { userId, orderId, currency, referralSnapshot } = body.payload;
  const { attribution: a, commission } = referralSnapshot;
  const eventId = `${key}-event`, referralId = `${key}-ref`;
  const ids = [`${key}-one`, `${key}-two`];
  await db.transaction(async tx => {
    const { buyer } = await buyerFor(tx, actor, projectId, userId);
    const { sourceNamespaceId } = await lockOrder(tx, projectId, orderId);
    const definition = await definitionId(tx, projectId, "purchase");
    const [label] = await tx.select({ name: p.eventDefinition.name }).from(p.eventDefinition)
      .where(eq(p.eventDefinition.id, definition));
    await tx.insert(p.referral).values({ ...scope, id: referralId, externalId: userId,
      referrerId: a.referrerParticipantId, codeId: a.codeId, appliedCode: a.codeValue });
    await tx.insert(p.event).values({ ...scope, id: eventId, codeId: a.codeId, referralId, participantId: buyer.id,
      definitionId: definition, mode: "frozen", profile: "partner", transport: "api", status: "processed", outcome: "processed",
      businessKey: orderId, occurredAt: new Date(body.timestamp),
      metadata: { schemaVersion: 2, source: "api", orderId, orderAmountMinor: 101, currency, referralSnapshot },
      ruleSnapshot: { revision: 1, rules: commission.rules, inputTimestamp: body.timestamp } });
    await tx.insert(p.purchase).values({ ...scope, id: eventId, buyerId: buyer.id, eventId, sourceNamespaceId,
      resourceType: "order", externalResourceId: orderId, paidMinor: 101n, currency, mode: "frozen", firstPaidOnly: true });
    await tx.insert(p.firstClaim).values({ projectId, buyerId: buyer.id, eventId });
    await tx.insert(p.commission).values(commission.rules.map(({ ruleId }, i) => ({
      ...scope, id: ids[i]!, eventId, ruleId, participantId: a.referrerParticipantId, type: "cash", currency,
      amountMinor: i ? 2n : drift ? 4n : 3n, initialStatus: i ? "approved" : "disbursed",
      disbursedAt: i ? null : new Date(body.timestamp), metadata: { schemaVersion: 1, notes: `Generated from ${label!.name} event` },
    })));
  });
  await run(archivePartnerProgram(actor, { ...scope, revision: active.revision }));
  if (drift) expect(await result(purchase(body))).toBe("conflict");
  else expect(await run(purchase(body))).toMatchObject({ eventId, referralId, duplicate: true, rewardIds: ids });
  expect(await counted()).toEqual({ purchases: 1, claims: 1, commissions: 2, referrals: 1 });
  const awards = await db.select().from(p.commission).where(eq(p.commission.projectId, projectId));
  expect(awards.toSorted((a, b) => a.id.localeCompare(b.id))).toMatchObject([
    { id: ids[0], amountMinor: drift ? 4n : 3n, initialStatus: "disbursed", disbursedAt: new Date(body.timestamp) },
    { id: ids[1], amountMinor: 2n, initialStatus: "approved", disbursedAt: null },
  ]);
});

it("approvedAtAcceptance: neither a known rule ID nor acceptedAt permits repricing or inventing an older order", async () => {
  const { body, actor, owner, credential, purchase, counted, active, scope } = await setup("superseded");
  const forged = structuredClone(body);
  forged.payload.referralSnapshot.commission.rules[0]!.config.reward.amount = 99;
  expect(await result(purchase(forged))).toBe("conflict");
  const { orderId, userId: externalId, referralSnapshot: snapshot } = body.payload;
  const [time] = await db.$client`SELECT clock_timestamp() AS now`;
  await db.insert(p.orderEvidence).values({ ...scope, orderId, externalId, snapshot, version: active.version,
    evidence: "Verified sales register entry 104", closedAt: new Date(time!.now as Date) });
  const legacy: PartnerKey = { ...credential, grant: { ...credential.grant, actions: ["classic"], programId: null } };
  expect(await result(acceptClassic(legacy, "direct", "purchase", { productId: scope.projectId, timestamp: body.timestamp,
    payload: { userId: externalId, orderId, orderAmount: 1.01, currency: "USD" } }))).toBe("conflict");
  await run(setPartnerCodeActive(actor, { projectId: scope.projectId, codeId: owner.codeId, isActive: false }));
  await run(archivePartnerProgram(actor, { ...scope, revision: active.revision }));
  const unknown = structuredClone(body);
  unknown.payload.orderId = "other";
  expect(await result(purchase(unknown))).toBe("conflict");
  expect(await result(purchase({ ...body, payload: { ...body.payload, userId: "another" } }))).toBe("conflict");
  expect(await result(purchase(forged))).toBe("conflict");
  expect(await counted()).toEqual({ purchases: 0, claims: 0, commissions: 0, referrals: 0 });
  expect((await run(purchase(body))).rewards.map(r => r.amountMinor)).toEqual([3, 2]);
});

it("a parked refund uses the frozen revision for both fixed and percentage awards without repricing a replay", async () => {
  const { active, actor, body, credential, purchase, scope } = await setup("frozen-refund", true);
  await db.insert(s.adjustmentAdmission).values({ ...scope, version: active.version, policy: "proportional",
    evidence: "Approved proportional refunds, including fixed awards" });
  const adjuster: PartnerKey = { ...credential, grant: { ...credential.grant, actions: ["adjust"] } };
  const debit = { productId: body.productId, programId: body.programId, orderId: body.payload.orderId,
    customerExternalId: body.payload.userId, resourceType: "order", currency: body.payload.currency, amountMinor: "50",
    kind: "refund", externalOperationId: "bank:order:1", occurredAt: body.timestamp, evidenceId: "debit" };
  const early = await run(adjustPartnerPurchase(adjuster, debit));
  expect(early.state).toBe("pending");
  const receipt = await run(purchase(body));
  expect(receipt.rewards.map(r => r.amountMinor)).toEqual([3, 2]);
  const lines = await db.select().from(s.commissionNet).where(eq(s.commissionNet.eventId, receipt.eventId))
    .orderBy(s.commissionNet.originalMinor);
  expect(lines.map(line => [line.originalMinor, line.netMinor])).toEqual([[2n, 1n], [3n, 2n]]);
  await run(archivePartnerProgram(actor, { ...scope, revision: active.revision }));
  expect(await run(adjustPartnerPurchase(adjuster, debit))).toEqual({ ...early, state: "applied", duplicate: true });
  expect(await result(adjustPartnerPurchase(adjuster, { ...debit, evidenceId: "changed" }))).toBe("conflict");
  expect(await run(purchase(body))).toEqual({ ...receipt, duplicate: true });
  expect(await db.$count(s.commissionDelta, eq(s.commissionDelta.projectId, scope.projectId))).toBe(2);
});

it("a failed second award rolls back buyer, attribution, ownership and claim with the first award", async () => {
  const { body, purchase, counted, scope } = await setup("atomic");
  const sql = db.$client;
  await sql`CREATE FUNCTION refuse_bonus() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
    IF NEW.amount_minor=2 THEN RAISE EXCEPTION 'bonus refused' USING ERRCODE='23514'; END IF;
    RETURN NEW; END;$$`;
  await sql`CREATE TRIGGER refuse_bonus BEFORE INSERT ON partner.commission FOR EACH ROW EXECUTE FUNCTION refuse_bonus()`;
  try { expect(await result(purchase(body))).toBe("invalid"); }
  finally {
    await sql`DROP TRIGGER refuse_bonus ON partner.commission`;
    await sql`DROP FUNCTION refuse_bonus()`;
  }
  expect(await counted()).toEqual({ purchases: 0, claims: 0, commissions: 0, referrals: 0 });
  expect(await db.$count(p.resourceOwner, eq(p.resourceOwner.projectId, scope.projectId))).toBe(0);
  expect(await db.$count(schema.participant, and(eq(schema.participant.projectId, scope.projectId),
    eq(schema.participant.externalId, body.payload.userId)))).toBe(0);
  expect((await run(purchase(body))).duplicate).toBe(false);
});

it("a discount-only order still owns the buyer's first claim without a zero commission", async () => {
  const { body, purchase, counted } = await setup("discount", false, true);
  const other = structuredClone(body);
  other.payload.orderId = "competing";
  const results = await Promise.all([result(purchase(body)), result(purchase(other))]);
  expect(results.sort()).toEqual(["conflict", "success"]);
  expect(await counted()).toEqual({ purchases: 1, claims: 1, commissions: 0, referrals: 1 });
});

it("a first-payment claim follows the buyer across two programs, not each program independently", async () => {
  const { actor, body, purchase, scope: { projectId }, credential, counted } = await setup("two-programs");
  const { programId, revision } = await run(createPartnerProgram(actor, { projectId, name: "Buyer programme", templateId: "double-sided" }));
  const scope = { projectId, programId };
  await run(savePartnerProgram(actor, { ...scope, revision, serverTracking: true, firstPaidOnly: true,
    basis: null, currency: "USD", discount: { valueType: "fixed", value: 1, currency: "USD" } }));
  const review = await run(getPartnerProgram(actor, scope));
  await run(reviewEconomics(actor, { ...scope, version: review.version, revision: review.revision,
    reviewedPeriod: review.period, termsFingerprint: review.termsFingerprint, reviewFingerprint: review.reviewFingerprint,
    currency: "USD", basis: null, edgeExamplesApproved: true, ownershipPolicyVerified: true, calculationVersion: 1 }));
  const owner = await run(enrollPartnerReferrer(actor, { ...scope, ownerUserId: world.users.memberA.userId,
    externalOwnershipVerified: true, evidence: "Verified seller contract" }));
  const other: PartnerKey = { ...credential, grant: { ...credential.grant, programId } };
  const offer = await run(resolveReferralCode(other, { productId: projectId, programId,
    customerExternalId: body.payload.userId, code: owner.code }));
  const [time] = await db.$client`SELECT clock_timestamp() AS now`;
  const later = new Date(time!.now as Date).toISOString();
  const second = structuredClone(body);
  second.programId = programId;
  second.timestamp = later;
  second.payload.orderId = "second";
  const snapshot = second.payload.referralSnapshot;
  snapshot.acceptedAt = later;
  snapshot.commission = offer.commission;
  snapshot.buyerDiscount = offer.buyerDiscount;
  snapshot.attribution = { productId: projectId, programId, codeId: offer.codeId, codeValue: offer.canonicalCode,
    referrerParticipantId: offer.referrerParticipantId };
  snapshot.pricing = { ...snapshot.pricing, baseAmountMinor: 201, discountAmountMinor: 100, buyerDiscountApplicable: true };
  const results = await Promise.all([result(purchase(body)), result(recordMinorPurchase(other, second))]);
  expect(results.sort()).toEqual(["conflict", "success"]);
  expect(await counted()).toMatchObject({ purchases: 1, claims: 1, referrals: 1 });
  for (const [key, code] of [[credential, body.payload.referralSnapshot.attribution.codeValue], [other, owner.code]] as const) {
    const again = resolveReferralCode(key, { productId: projectId, programId: key.grant.programId,
      code, customerExternalId: body.payload.userId });
    expect(await result(again)).toBe("conflict");
  }
});
it("a single order resource cannot become both a classic and a frozen payment", async () => {
  const { body, credential, purchase, counted } = await setup("two-modes");
  const key: PartnerKey = { ...credential, grant: { ...credential.grant, actions: ["classic"], programId: null } };
  const classic = acceptClassic(key, "partner", "purchase", { productId: body.productId, timestamp: body.timestamp,
    payload: { userId: body.payload.userId, orderId: body.payload.orderId, orderAmount: 1.01, currency: "USD" } });
  expect((await Promise.all([result(classic), result(purchase(body))])).sort()).toEqual(["conflict", "success"]);
  expect((await counted()).purchases).toBe(1);
  expect(await db.$count(p.resourceOwner, eq(p.resourceOwner.projectId, body.productId))).toBe(1);
});

type Terms = Pick<ConsoleRequest<"partner.configure">, "currency" | "cash" | "basis" | "discount" | "firstPaidOnly" | "startDate">;
const discounted = { baseAmountMinor: 101, discountAmountMinor: 51, payableAmountMinor: 50, buyerDiscountApplicable: true };
const full = { baseAmountMinor: 50, discountAmountMinor: 0, payableAmountMinor: 50, buyerDiscountApplicable: false };
const rub = { currency: "RUB", basis: "payable_amount", firstPaidOnly: true,
  cash: { valueType: "fixed", value: 1, currency: "RUB" } } as const;
const halfOff = { valueType: "percentage", value: 50, currency: "RUB" } as const;

async function campaign({ projectId, actor }: { projectId: string; actor: Principal },
  { bonus, imported, ...terms }: Terms & { bonus?: boolean; imported?: { startDate?: SQL; endDate?: SQL } }, ownerUserId = world.users.memberA.userId) {
  const { programId, revision } = await run(createPartnerProgram(actor, { projectId, name: "Sales", templateId: terms.discount ? "double-sided" : "single-sided" }));
  const scope = { projectId, programId };
  const more = bonus ? await run(createPartnerRule(actor, { ...scope, revision,
    name: "Order bonus", type: "bonus", priority: 2, isActive: true, config: { schemaVersion: 1,
      trigger: { event: "purchase" }, participantType: "referrer", conditions: { firstPaidOnly: true },
      reward: { type: "cash", amount: 0.02, unit: "fixed", currency: "USD" } } })) : null;
  await run(savePartnerProgram(actor, { ...scope, revision: more?.revision ?? revision,
    stackIds: more ? [more.id] : [], serverTracking: true, ...terms }));
  if (imported) await db.update(p.program).set({ ...imported, revision: sql`${p.program.revision} + 1` }).where(eq(p.program.id, programId));
  const draft = await run(getPartnerProgram(actor, scope));
  const active = await run(reviewEconomics(actor, { ...scope, version: draft.version, revision: draft.revision,
    reviewedPeriod: draft.period, termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint,
    currency: terms.currency, basis: terms.basis, edgeExamplesApproved: true, ownershipPolicyVerified: true, calculationVersion: 1 }));
  const owner = await run(enrollPartnerReferrer(actor, { ...scope, ownerUserId,
    externalOwnershipVerified: true, evidence: "Verified seller contract" }));
  const key: PartnerKey = { id: "seller", issuedBy: actor.id, grant: {
    ...scope, workspaceId: actor.workspaceId, environment: "live", actions: ["purchase", "resolve"],
  } };
  const lookup = (customerExternalId: string) => resolveReferralCode(key, {
    productId: projectId, programId, code: owner.code, customerExternalId,
  });
  async function quote(userId: string, orderId: string, amounts: typeof discounted): Promise<FrozenPurchase> {
    const { codeId, canonicalCode, referrerParticipantId, currency, calculationVersion, firstPaidOnly,
      buyerDiscount, commission } = await run(lookup(userId));
    const [clock] = await db.$client`SELECT clock_timestamp() AS now`;
    const timestamp = new Date(clock!.now as Date).toISOString();
    return { productId: projectId, programId, timestamp, payload: { userId, orderId, currency,
      orderAmountMinor: amounts.payableAmountMinor, customer: { name: "Buyer", email: `${userId}@example.test` },
      referralSnapshot: { schemaVersion: 1, calculationVersion, firstPaidOnly, acceptedAt: timestamp, offerVersion: "a".repeat(64),
        attribution: { productId: projectId, programId, codeId, codeValue: canonicalCode, referrerParticipantId },
        buyerDiscount, commission, pricing: { currency, planCode: "base", priceVersion: "1", buyerDiscountReason: null, ...amounts } } } };
  }
  return { key, scope, owner, active, lookup, quote };
}

it("reciprocal first payments reach the write barrier together and credit the opposite seller", async () => {
  const shop = await salesProject("reciprocal");
  const a = await campaign(shop, rub, world.users.adminA.userId);
  const b = await campaign(shop, { ...rub, discount: halfOff });
  const aBuys = await b.quote(world.users.adminA.userId, "a-buys", discounted);
  const bBuys = await a.quote(world.users.memberA.userId, "b-buys", full);
  // Do not race lazy creation of shared infrastructure before the buyer locks.
  await db.transaction(async tx => {
    await apiSource(tx, shop.projectId);
    await definitionId(tx, shop.projectId, "purchase");
  });
  const gate = hold(db, tx => tx.execute(sql`LOCK TABLE partner.referral IN SHARE MODE`));
  const pid = await gate.pid;
  const receipts = Promise.all([run(recordMinorPurchase(b.key, aBuys)), run(recordMinorPurchase(a.key, bBuys))]);
  try { await expect.poll(() => waitingFor(db, pid), { timeout: 5000 }).toHaveLength(2); }
  finally { await gate.release(); }
  const [first, second] = await receipts;
  for (const [ack, buyerId, participantId] of [[first, a.owner.participantId, b.owner.participantId],
    [second, b.owner.participantId, a.owner.participantId]] as const) {
    expect(ack).toMatchObject({ participantId: buyerId, referrerParticipantId: participantId,
      rewards: [{ participantId, amountMinor: 100, currency: "RUB" }], duplicate: false });
    expect(await db.select().from(p.firstClaim).where(eq(p.firstClaim.eventId, ack.eventId))).toMatchObject([{ buyerId }]);
    expect(await db.select().from(p.event).where(eq(p.event.id, ack.eventId))).toMatchObject([
      { participantId: buyerId, outcome: "processed", status: "processed" },
    ]);
    expect(await db.select().from(p.commission).where(eq(p.commission.eventId, ack.eventId))).toMatchObject([
      { id: ack.rewardIds[0], participantId, amountMinor: 100n, currency: "RUB", initialStatus: "pending_disbursal" },
    ]);
  }
}, 15_000);

it("one first-only claim survives two recurring sales with separate referrals, awards and replays", async () => {
  const shop = await salesProject("recurring");
  const initial = await campaign(shop, { ...rub, discount: halfOff });
  const recurring = await campaign(shop, { ...rub, firstPaidOnly: false, cash: { ...rub.cash, value: 2 } });
  const body = await initial.quote("buyer", "first", discounted);
  const first = await run(recordMinorPurchase(initial.key, body));
  expect(first.rewards).toMatchObject([{ amountMinor: 100, currency: "RUB", participantId: initial.owner.participantId }]);
  const claims = () => db.select().from(p.firstClaim).where(eq(p.firstClaim.projectId, shop.projectId));
  const original = await claims();
  expect(original).toMatchObject([{ buyerId: first.participantId, eventId: first.eventId }]);
  const sales = [first];
  for (const orderId of ["one", "two"]) {
    const order = await recurring.quote("buyer", orderId, full);
    expect(order.payload.referralSnapshot.firstPaidOnly).toBe(false);
    const ack = await run(recordMinorPurchase(recurring.key, order));
    expect(ack).toMatchObject({ orderId, duplicate: false, participantId: first.participantId, rewards: [
      { amountMinor: 200, currency: "RUB", participantId: initial.owner.participantId },
    ] });
    expect(ack.rewards[0]!.ruleId).not.toBe(first.rewards[0]!.ruleId);
    expect(await run(recordMinorPurchase(recurring.key, order))).toEqual({ ...ack, duplicate: true });
    expect(await db.select().from(p.commission).where(eq(p.commission.eventId, ack.eventId))).toMatchObject([
      { id: ack.rewardIds[0], ruleId: ack.rewards[0]!.ruleId, programId: recurring.scope.programId, amountMinor: 200n },
    ]);
    expect(await db.select().from(p.referral).where(eq(p.referral.id, ack.referralId))).toMatchObject([
      { ...recurring.scope, codeId: recurring.owner.codeId, externalId: "buyer" },
    ]);
    sales.push(ack);
  }
  for (const ids of [sales.map(r => r.eventId), sales.map(r => r.referralId), sales.flatMap(r => r.rewardIds)])
    expect(new Set(ids).size).toBe(3);
  const another = { ...body, payload: { ...body.payload, orderId: "another-first" } };
  expect(await result(recordMinorPurchase(initial.key, another))).toBe("conflict");
  expect(await claims()).toEqual(original);
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, shop.projectId))).toBe(3);
});

it.each([
  { currency: "RUB", discount: halfOff, expected: { kind: "percent", percentDecimal: "50" } },
  { currency: "USD", discount: { valueType: "fixed", value: 0.51, currency: "USD" }, expected: { kind: "fixed", amountMinor: 51 } },
] as const)("buyer-only $currency checkout claims the sale once without manufacturing a commission", async ({ currency, discount, expected }) => {
  const shop = await salesProject(`only-${currency.toLowerCase()}`);
  const { projectId } = shop;
  const { key, scope, quote, lookup, owner } = await campaign(shop, { currency, discount, basis: null, firstPaidOnly: true });
  const input = await quote("buyer", "buyer-only", discounted);
  expect(input.payload.referralSnapshot).toMatchObject({ buyerDiscount: expected, commission: { basis: null, rules: [] },
    pricing: { currency, ...discounted } });
  const ack = await run(recordMinorPurchase(key, input));
  expect(ack).toMatchObject({ duplicate: false, rewardIds: [], rewards: [], referrerParticipantId: owner.participantId });
  const facts = () => Promise.all([
    db.select().from(p.event).where(eq(p.event.projectId, projectId)),
    db.select().from(p.purchase).where(eq(p.purchase.projectId, projectId)),
    db.select().from(p.firstClaim).where(eq(p.firstClaim.projectId, projectId)),
    db.select().from(p.referral).where(eq(p.referral.projectId, projectId)),
    db.select().from(p.commission).where(eq(p.commission.projectId, projectId)),
  ]);
  const before = await facts();
  expect(before).toMatchObject([
    [{ ...scope, id: ack.eventId, outcome: "processed", status: "processed", participantId: ack.participantId, referralId: ack.referralId }],
    [{ buyerId: ack.participantId, eventId: ack.eventId, paidMinor: 50n, currency }],
    [{ buyerId: ack.participantId, eventId: ack.eventId }],
    [{ id: ack.referralId, referrerId: owner.participantId, codeId: owner.codeId, externalId: "buyer" }], [],
  ]);
  expect(await run(recordMinorPurchase(key, input))).toEqual({ ...ack, duplicate: true });
  expect(await result(lookup("buyer"))).toBe("conflict");
  expect(await facts()).toEqual(before);
});

it("only verified pre-archive orders settle at the old rate; retries and first claims stay immutable", async () => {
  const shop = await salesProject("archived");
  const { actor, projectId } = shop;
  const { active, scope, owner, key, quote, lookup } = await campaign(shop, { ...rub, discount: halfOff });
  const original = await quote("buyer", "first", discounted);
  const late = await quote("second", "late", discounted);
  const ack = await run(recordMinorPurchase(key, original));
  expect(ack.rewards).toMatchObject([{ amountMinor: 100, currency: "RUB", participantId: owner.participantId }]);
  const snapshot = late.payload.referralSnapshot;
  await db.insert(p.orderEvidence).values({ ...scope, orderId: "late", externalId: "second", snapshot, version: active.version,
    evidence: "Sales register 105", closedAt: sql`clock_timestamp()` });
  const changed = await run(savePartnerProgram(actor, { ...scope, revision: active.revision, serverTracking: true,
    ...rub, cash: { ...rub.cash, value: 2 } }));
  await run(setPartnerCodeActive(actor, { projectId, codeId: owner.codeId, isActive: false }));
  await run(archivePartnerProgram(actor, { ...scope, revision: changed.revision }));
  expect(await run(lookup("fresh").pipe(Effect.flip))).toMatchObject({ reason: "inactive" });
  expect(await run(recordMinorPurchase(key, original))).toEqual({ ...ack, duplicate: true });
  const tampered = { ...snapshot, offerVersion: "c".repeat(64) };
  await expect(db.update(p.event).set({ metadata: { schemaVersion: 2, source: "api", orderId: "first",
    currency: "RUB", orderAmountMinor: 50, referralSnapshot: { ...original.payload.referralSnapshot, offerVersion: tampered.offerVersion } } })
    .where(eq(p.event.id, ack.eventId))).rejects.toThrow();
  await expect(db.delete(p.code).where(eq(p.code.id, owner.codeId))).rejects.toThrow();
  await expect(db.insert(p.firstClaim).values({ projectId, buyerId: owner.participantId, eventId: ack.eventId })).rejects.toThrow();
  const [clock] = await db.$client`SELECT clock_timestamp() AS now`;
  late.timestamp = new Date(clock!.now as Date).toISOString();
  expect(await result(recordMinorPurchase(key, { ...late, payload: { ...late.payload, referralSnapshot: tampered } }))).toBe("conflict");
  const paid = await run(recordMinorPurchase(key, late));
  expect(paid).toMatchObject({ codeId: owner.codeId, duplicate: false, rewards: [
    { ruleId: ack.rewards[0]!.ruleId, participantId: owner.participantId, amountMinor: 100, currency: "RUB" },
  ] });
  expect(await run(recordMinorPurchase(key, late))).toEqual({ ...paid, duplicate: true });
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, projectId))).toBe(2);
});

it.each([
  ["base_amount", 51], ["payable_amount", 25],
] as const)("50 percent of %s is independent of the discount threshold", async (basis, want) => {
  const shop = await salesProject(`min-${basis.replace("_", "-")}`);
  const { quote, key } = await campaign(shop, { ...rub, basis, cash: halfOff, discount: { ...halfOff, minPurchaseAmount: 1.01 } });
  const at = await quote("buyer", "at", discounted);
  expect(at.payload.referralSnapshot.buyerDiscount).toMatchObject({ minPurchaseAmountMinor: 101 });
  expect((await run(recordMinorPurchase(key, at))).rewards).toMatchObject([{ amountMinor: want, currency: "RUB" }]);
  const below = await quote("other", "below", { ...full, baseAmountMinor: 100, payableAmountMinor: 100 });
  expect((await run(recordMinorPurchase(key, below))).rewards).toMatchObject([{ amountMinor: 50, currency: "RUB" }]);
});

it("expired discount validity refuses a new quote even while its program remains active", async () => {
  const shop = await salesProject("expired");
  const { lookup } = await campaign(shop, { ...rub, discount: { ...halfOff, validityDays: 1 }, startDate: "2020-03-01T00:00:00Z" });
  expect(await run(lookup("buyer").pipe(Effect.flip))).toMatchObject({ reason: "inactive" });
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, shop.projectId))).toBe(0);
});

it("a six-place commission retains the zero reward ID and credits a full minor unit on a larger order", async () => {
  const shop = await salesProject("six-places");
  const { quote, key } = await campaign(shop, { ...rub, firstPaidOnly: false, cash: { ...halfOff, value: 0.000001 } });
  for (const [amount, expected] of [[50, 0], [100_000_000, 1]] as const) {
    const input = await quote("buyer", `order-${amount}`, { ...full, baseAmountMinor: amount, payableAmountMinor: amount });
    const ack = await run(recordMinorPurchase(key, input));
    expect(ack.rewards).toMatchObject([{ id: expect.any(String), amountMinor: expected, currency: "RUB" }]);
    expect(ack.rewardIds).toEqual([ack.rewards[0]!.id]);
    expect(await db.select().from(p.commission).where(eq(p.commission.eventId, ack.eventId))).toMatchObject([
      { id: ack.rewardIds[0], amountMinor: BigInt(expected) },
    ]);
    expect(await run(recordMinorPurchase(key, input))).toEqual({ ...ack, duplicate: true });
  }
});

it("does not reuse a frozen order's referral on an unrelated unscoped classic purchase", async () => {
  const { body, credential, purchase, counted } = await setup("frozen-unscoped");
  const sale = await run(purchase(body));
  const key: PartnerKey = { ...credential, grant: { ...credential.grant, actions: ["classic"], programId: null } };
  const classic = { productId: body.productId, timestamp: body.timestamp,
    payload: { userId: body.payload.userId, orderId: "other", orderAmount: 2 } };
  const receipt = await run(acceptClassic(key, "direct", "purchase", classic));
  expect(await db.select().from(p.event).where(eq(p.event.id, receipt.eventId))).toMatchObject([
    { participantId: sale.participantId, programId: null, referralId: null, codeId: null, outcome: "processed" },
  ]);
  expect(await run(acceptClassic(key, "partner", "purchase", classic))).toEqual(receipt);
  expect(await result(acceptClassic(key, "partner", "purchase", { ...classic, programId: body.programId,
    payload: { ...classic.payload, orderId: "explicit" } }))).toBe("forbidden");
  expect(await counted()).toEqual({ purchases: 2, referrals: 1, claims: 1, commissions: 2 });
});

it("uses the reviewed F purchase stack, not retained signup rules or new conversion restrictions", async () => {
  const { projectId, actor } = await salesProject("imported-stack");
  const programId = "imported-stack", scope = { projectId, programId };
  const approvedAt = new Date("2024-01-01T00:00:00Z");
  const currency = "USD", basis = "payable_amount";
  const rewardConfig = { referrer: { type: "cash", valueType: "fixed", value: 1, currency, basis } };
  const rules = [0, 1].map((amount, priority) => ({
    id: `retained-${priority}`, priority, type: "cash", origin: "custom" as const,
    config: { schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer",
      reward: { type: "cash", amount, currency, unit: "fixed", minPurchaseAmount: 50, validityDays: 7 } },
  }));
  const commission = { basis, rules: rules.toReversed().map(({ id: ruleId, priority, config }) => ({ ruleId, priority, config })) };
  const economics = { calculationVersion: 1, firstPaidOnly: false, currency, buyerDiscount: { kind: "none" }, validityDays: null, commission };
  const termsId = "retained-terms";
  const [program] = await db.insert(p.program).values({ id: programId, projectId, name: "Imported", templateId: "single-sided",
    mode: "frozen", status: "active", serverTracking: true, approvedEconomics: economics, approvedBy: actor.id, approvedAt,
    config: { rewardConfig, serverTracking: { approvedBy: actor.id, approvedAt: approvedAt.toISOString(),
      calculationVersion: 1, ownershipVerified: true }, selfService: { enabled: false, termsId } } }).returning();
  await db.insert(p.rule).values([...rules.map(r => ({ ...scope, ...r, name: r.id, isActive: true })),
    { ...scope, id: "retained-welcome", name: "Welcome", type: "welcome_bonus", priority: 2, origin: "custom", isActive: true,
      config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee",
        reward: { type: "cash", amount: 25, unit: "fixed", currency } } }]);
  const digest = partnerTermsFingerprint(program!, rules);
  const edition = { ...scope, version: 1, economics, effectiveRules: rules };
  await db.insert(p.programReview).values({ ...edition, approvedBy: actor.id, approvedAt, digest, rewardConfig,
    confirmation: { source: "F" } });
  await db.insert(p.terms).values({ ...edition, id: termsId, publishedBy: actor.id, mode: "frozen",
    body: "Reviewed terms for the retained purchase commission. ".repeat(5), fingerprint: digest });
  expect(await db.transaction(tx => currentTermsId(tx, program!))).toBe(termsId);
  const owner = await run(enrollPartnerReferrer(actor, { ...scope, ownerUserId: world.users.memberA.userId,
    externalOwnershipVerified: true, evidence: "Verified contract" }));
  const key: PartnerKey = { id: "retained", issuedBy: actor.id, grant: {
    ...scope, workspaceId: actor.workspaceId, environment: "live", actions: ["resolve", "purchase"],
  } };
  const resolution = await run(resolveReferralCode(key, { productId: projectId, programId, code: owner.code, customerExternalId: "customer" }));
  expect(resolution.commission).toEqual(commission);
  const [clock] = await db.$client`SELECT clock_timestamp() AS now`;
  const timestamp = new Date(clock!.now as Date).toISOString();
  const order = { productId: projectId, programId, timestamp, payload: { userId: "customer", orderId: "retained-sale",
    orderAmountMinor: full.payableAmountMinor, currency, customer: { name: "Buyer", email: "customer@example.test" },
    referralSnapshot: { schemaVersion: 1, calculationVersion: 1,
      acceptedAt: timestamp, firstPaidOnly: false, offerVersion: "a".repeat(64), commission, buyerDiscount: economics.buyerDiscount,
      attribution: { productId: projectId, programId, codeId: owner.codeId, codeValue: owner.code,
        referrerParticipantId: resolution.referrerParticipantId },
      pricing: { currency, planCode: "base", priceVersion: "1", buyerDiscountReason: null, ...full } } } };
  const ack = await run(recordMinorPurchase(key, order));
  expect(ack.rewards).toMatchObject([{ ruleId: "retained-1", amountMinor: 100 }, { ruleId: "retained-0", amountMinor: 0 }]);
  expect(await run(recordMinorPurchase(key, order))).toEqual({ ...ack, duplicate: true });
  await db.update(p.rule).set({ isActive: false }).where(eq(p.rule.id, "retained-1"));
  expect(await db.transaction(tx => currentTermsId(tx, program!))).toBeNull();
  expect(await result(resolveReferralCode(key, { productId: projectId, programId, code: owner.code,
    customerExternalId: "next" }))).toBe("conflict");
});

it("accepts the exact last instant of a buyer discount, not a later fraction of that millisecond", async () => {
  const shop = await salesProject("discount-edge");
  const [clock] = await db.$client`SELECT clock_timestamp() AS now`;
  const start = new Date(clock!.now as Date);
  const { quote, key } = await campaign(shop, { ...rub, startDate: start.toISOString(), discount: { ...halfOff, validityDays: 1 } });
  const input = await quote("buyer", "boundary", discounted);
  const end = new Date(start.getTime() + 86_400_000).toISOString();
  input.timestamp = end.replace("Z", "0001Z");
  input.payload.referralSnapshot.acceptedAt = input.timestamp;
  expect(await result(recordMinorPurchase(key, input))).toBe("conflict");
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, shop.projectId))).toBe(0);
  input.payload.referralSnapshot.acceptedAt = end;
  const accepted = await run(recordMinorPurchase(key, input));
  expect(accepted.rewards).toMatchObject([{ amountMinor: 100 }]);
  expect(await run(recordMinorPurchase(key, input))).toEqual({ ...accepted, duplicate: true });
});

it.each(["end", "validity"])("honors the imported %s boundary down to the last wire digit", async kind => {
  const shop = await salesProject(`precise-${kind}`);
  const start = Date.now() - 3_600_000;
  const stamp = (time: number) => new Date(time).toISOString().slice(0, 19);
  const end = stamp(start + 86_400_000);
  const { key, quote } = await campaign(shop, { ...rub, firstPaidOnly: false,
    ...(kind === "end" ? { imported: { endDate: sql`${end + ".123900Z"}::timestamptz` } } : {
      discount: { ...halfOff, validityDays: 1 }, startDate: new Date(start).toISOString(),
      imported: { startDate: sql`${stamp(start) + ".123900Z"}::timestamptz` },
    }),
  });
  for (const fraction of ["123500", "123900", "1239001"]) {
    const input = await quote("buyer", `order-${fraction}`, kind === "end" ? full : discounted);
    input.timestamp = `${end}.124Z`;
    input.payload.referralSnapshot.acceptedAt = `${end}.${fraction}Z`;
    expect(await result(recordMinorPurchase(key, input))).toBe(fraction === "1239001" ? "conflict" : "success");
  }
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, shop.projectId))).toBe(2);
});

it("preserves an accepted order across concurrent duplicate activations", async () => {
  const { actor, body, purchase, owner, scope, counted } = await setup("activation-time");
  const activate = () => run(setPartnerCodeActive(actor, { projectId: scope.projectId, codeId: owner.codeId, isActive: true }));
  await Promise.all([activate(), activate()]);
  expect(await result(purchase(body))).toBe("success");
  expect(await counted()).toMatchObject({ purchases: 1, claims: 1 });
});

it.each(["activation", "consent"])("requires %s at the exact acceptance instant", async boundary => {
  const shop = await salesProject(`exact-${boundary}`);
  const { actor } = shop;
  const { scope, owner, key, quote } = await campaign(shop, rub);
  const input = await quote("buyer", "precise", full);
  const second = new Date(Date.now() + 60_000).toISOString().slice(0, 19);
  const instant = sql`${second + ".123700Z"}::timestamptz`;
  if (boundary === "activation") {
    await run(setPartnerCodeActive(actor, { projectId: scope.projectId, codeId: owner.codeId, isActive: false }));
    await db.update(p.code).set({ isActive: true, updatedAt: instant }).where(eq(p.code.id, owner.codeId));
  } else {
    const current = await run(partnerSettings(actor, scope));
    const { termsId } = await run(publishPartnerTerms(actor, { ...scope, expectedTermsId: current.termsId,
      termsFingerprint: current.fingerprint, confirmReviewedRules: true, body: "Reviewed partner terms. ".repeat(12) }));
    await db.insert(p.acceptance).values({ ...scope, id: "consent-time", participantId: owner.participantId,
      userId: world.users.memberA.userId, termsId, createdAt: instant });
  }
  input.timestamp = `${second}.124Z`;
  input.payload.referralSnapshot.acceptedAt = `${second}.1236999Z`;
  expect(await result(recordMinorPurchase(key, input))).toBe("conflict");
  input.payload.referralSnapshot.acceptedAt = `${second}.123700Z`;
  const ack = await run(recordMinorPurchase(key, input));
  expect(ack.rewards).toMatchObject([{ amountMinor: 100 }]);
  expect(await run(recordMinorPurchase(key, input))).toEqual({ ...ack, duplicate: true });
});
