import { type FrozenPurchase } from "@refref/api-contracts/v1";
import { partnerSchema as p, schema, settlementSchema as s, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import type { PartnerKey } from "@refref/types";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, createWorkspaceProject, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { acceptClassic, adjustPartnerPurchase, archivePartnerProgram, createPartnerProgram, createPartnerRule, enrollPartnerReferrer,
  getPartnerProgram, recordMinorPurchase, resolveReferralCode, reviewEconomics, savePartnerProgram,
  setPartnerCodeActive } from "../src/index.js";
import type { ReferralError } from "../src/service.js";
import { buyerFor } from "../src/partner/checkout.js";
import { definitionId } from "../src/partner/events.js";
import { lockOrder } from "../src/partner/order.js";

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

async function setup(key: string, group = false, discountOnly = false) {
  const { workspaceId, projectId } = await createWorkspaceProject(db.$client, key);
  const actor = { workspaceId, id: world.users.ownerA.userId, kind: "user" as const };
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: actor.id, role: "owner" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: group ? "group" : "individual" });
  const shell = await run(createPartnerProgram(actor, { projectId, name: "Sales", templateId: discountOnly ? "double-sided" : "single-sided" }));
  const scope = { projectId, programId: shell.programId };
  const more = discountOnly ? null : await run(createPartnerRule(actor, { ...scope, revision: shell.revision,
    name: "Order bonus", type: "bonus", priority: 2, isActive: true, config: { schemaVersion: 1,
      trigger: { event: "purchase" }, participantType: "referrer", conditions: { firstPaidOnly: true },
      reward: { type: "cash", amount: 0.02, unit: "fixed", currency: "USD" } } }));
  const basis = discountOnly ? null : "payable_amount";
  await run(savePartnerProgram(actor, { ...scope, revision: more?.revision ?? shell.revision, basis, serverTracking: true,
    firstPaidOnly: true, currency: "USD", stackIds: more ? [more.id] : [], ...(discountOnly ? {
      discount: { valueType: "fixed", value: 1, currency: "USD" },
    } : { cash: { valueType: "percentage", value: 2.5, currency: "USD" } }) }));
  const review = await run(getPartnerProgram(actor, scope));
  const active = await run(reviewEconomics(actor, { ...scope, version: review.version, revision: review.revision,
    reviewedPeriod: review.period, termsFingerprint: review.termsFingerprint, reviewFingerprint: review.reviewFingerprint,
    currency: "USD", basis, edgeExamplesApproved: true, ownershipPolicyVerified: true, calculationVersion: 1 }));
  const owner = await run(enrollPartnerReferrer(actor, { ...scope, ownerUserId: world.users.memberA.userId,
    externalOwnershipVerified: true, evidence: "Verified seller contract" }));
  const credential: PartnerKey = { id: "merchant", issuedBy: actor.id,
    grant: { ...scope, workspaceId, environment: "live", actions: ["purchase", "resolve"] } };
  const userId = "buyer";
  const terms = await run(resolveReferralCode(credential, { productId: projectId, programId: scope.programId,
    customerExternalId: userId, code: owner.code }));
  const { codeId, canonicalCode, referrerParticipantId, currency, productId, programId, calculationVersion,
    firstPaidOnly, buyerDiscount, commission } = terms;
  const [time] = await db.$client`SELECT clock_timestamp() AS now`;
  const timestamp = new Date(time!.now as Date).toISOString();
  const body: FrozenPurchase = { productId, programId, timestamp, payload: { userId,
    customer: { name: "Buyer", email: "buyer@example.test" }, orderId: "same-order", orderAmountMinor: 101,
    currency, referralSnapshot: { attribution: { productId, programId, referrerParticipantId, codeId, codeValue: canonicalCode },
      acceptedAt: timestamp, calculationVersion, firstPaidOnly, schemaVersion: 1, offerVersion: "a".repeat(64),
      buyerDiscount, commission, pricing: { currency, planCode: "base", priceVersion: "2026-01", baseAmountMinor: discountOnly ? 201 : 101,
        discountAmountMinor: discountOnly ? 100 : 0, payableAmountMinor: 101, buyerDiscountApplicable: discountOnly,
        buyerDiscountReason: null } } } };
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
  const { actor, body, purchase, scope, counted } = await setup(key, true);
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
  if (drift) expect(await result(purchase(body))).toBe("conflict");
  else expect(await run(purchase(body))).toMatchObject({ eventId, referralId, duplicate: true, rewardIds: ids });
  expect(await counted()).toEqual({ purchases: 1, claims: 1, commissions: 2, referrals: 1 });
  const awards = await db.select().from(p.commission).where(eq(p.commission.projectId, projectId));
  expect(awards.map(row => row.initialStatus).sort()).toEqual(["approved", "disbursed"]);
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
