import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { acceptClassic, partnerOffer } from "../src/index.js";
import { createPartnerEvent, definitionId } from "../src/partner/events.js";
import { endsAt } from "../src/partner/offer-policy.js";
import { lockOrder } from "../src/partner/order.js";
import type { ReferralError } from "../src/service.js";
import { offerFixture } from "./partner-offer-fixture.js";

let cluster: Awaited<ReturnType<typeof startPostgres>>, world: TenantWorld, db: DBType;
beforeAll(async () => {
  cluster = await startPostgres();
  db = drizzle(await migratedDatabase(cluster, "partner_offer"), { schema });
  world = await createTenantWorld(db.$client);
}, 60_000);
afterAll(async () => { await cluster?.close(); });
const run = <A>(op: Effect.Effect<A, ReferralError, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
const result = <A>(op: Effect.Effect<A, ReferralError, Database>) => run(Effect.match(op, {
  onFailure: ({ code }) => code, onSuccess: () => "ok" as const,
}));

it("mixedActivation: an open reservation or invoice cannot be stranded by a new purchase domain", async () => {
  const { key, request, bind, release, a } = await offerFixture(db, world, "mixedguard");
  const { reservationId } = await run(partnerOffer(key, "reserve", request));
  const projectId = request.productId;
  const [reservation] = await db.select().from(p.reservation).where(eq(p.reservation.id, reservationId));
  await db.insert(p.purchaseDomain).values([
    { projectId, id: "native", engine: "native", evidence: "Native population" },
    { projectId, id: "partner", engine: "partner", evidence: "Verified buyer" },
  ]);
  await db.insert(p.purchaseScope).values([
    { projectId, participantId: a.participantId, domainId: "native" },
    { projectId, participantId: reservation!.buyerId, domainId: "partner" },
  ]);
  const activate = () => db.$client`UPDATE partner.project_policy SET ingress='mixed', mixed_evidence='audited'
    WHERE project_id=${request.productId}`;
  await expect(activate()).rejects.toMatchObject({ code: "23514", message: "Partner work in progress" });
  await run(partnerOffer(key, "bind", bind(reservationId, "1000")));
  await expect(activate()).rejects.toMatchObject({ code: "23514", message: "Partner work in progress" });
  await run(partnerOffer(key, "release", release(reservationId)));
  await activate();
  expect(await db.select().from(p.projectPolicy).where(eq(p.projectPolicy.projectId, projectId))).toMatchObject([{ ingress: "mixed" }]);
});
it("replays an already bound legacy invoice with the checkout ID without admitting a different proof", async () => {
  const { key, request, bind, settle } = await offerFixture(db, world, "legacybind");
  const { reservationId } = await run(partnerOffer(key, "reserve", request));
  const binding = bind(reservationId, "1005", request.checkoutId);
  await db.update(p.reservation).set({ phase: "bound", invoiceId: binding.invoiceId, binding })
    .where(eq(p.reservation.id, reservationId));
  expect(await run(partnerOffer(key, "bind", binding))).toMatchObject({ state: "bound", reservationId });
  const payment = settle(reservationId, "1005", binding.invoiceId);
  const ack = await run(partnerOffer(key, "settle", payment));
  expect(await run(partnerOffer(key, "bind", binding))).toMatchObject({ state: "consumed", reservationId });
  expect(await result(partnerOffer(key, "bind", { ...binding, agreedMinor: "1006" }))).toBe("conflict");
  expect(await run(partnerOffer(key, "settle", payment))).toMatchObject({ applicationId: ack.applicationId, duplicate: true });
});

it("sameTenantAThenBThenA: a zero invoice uses a code but never counts as a paid sale", async () => {
  const { key, request, bind, settle, b, resolve } = await offerFixture(db, world, "once");
  const projectId = request.productId;
  expect(await run(partnerOffer(key, "resolve", resolve))).toMatchObject({ codeId: request.codeId, termsId: request.termsId });
  expect(await db.$count(p.reservation, eq(p.reservation.projectId, projectId))).toBe(0);
  const a = await run(partnerOffer(key, "reserve", request));
  const invoice = bind(a.reservationId, "0");
  await run(partnerOffer(key, "bind", invoice));
  const zero = settle(a.reservationId, "0");
  const receipt = await run(partnerOffer(key, "settle", zero));
  expect(receipt).toMatchObject({ kind: "zero", purchase: null, duplicate: false });
  expect(await run(partnerOffer(key, "settle", zero))).toEqual({ ...receipt, duplicate: true });
  expect(await db.$count(p.event, eq(p.event.projectId, projectId))).toBe(0);
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, projectId))).toBe(0);
  expect(await db.$count(p.commission, eq(p.commission.projectId, projectId))).toBe(0);
  const [owner] = await db.select().from(p.resourceOwner).where(eq(p.resourceOwner.projectId, projectId));
  expect(owner).toMatchObject({ resourceType: "invoice", applicationId: receipt.applicationId, purchaseId: null });
  const reserve = (change: object) => result(partnerOffer(key, "reserve", { ...request, ...change }));
  const next = await run(partnerOffer(key, "reserve", { ...request, checkoutId: "b", codeId: b.codeId }));
  await run(partnerOffer(key, "bind", bind(next.reservationId, "0", "invoice-b")));
  await run(partnerOffer(key, "settle", settle(next.reservationId, "0", "invoice-b")));
  expect(await db.$count(p.application, eq(p.application.projectId, projectId))).toBe(2);
  expect(await reserve({ checkoutId: "again" })).toBe("conflict");
  expect(await reserve({ checkoutId: "other", customerExternalId: "other" })).toBe("ok");
  expect(await reserve({ consentId: "new" })).toBe("conflict");
  expect(await result(partnerOffer(key, "settle", { ...zero, evidenceId: "misc" }))).toBe("conflict");
});

it("first-only reservations and classic payments exclude each other even before the tenant's first login", async () => {
  const { key, request, bind, release } = await offerFixture(db, world, "firstmajor", true);
  const classic = { ...key, grant: { ...key.grant, actions: ["classic" as const], programId: null } };
  const major = (userId: string) => acceptClassic(classic, "partner", "purchase", {
    productId: request.productId, timestamp: request.applyAt,
    payload: { userId, orderId: `classic-${userId}`, orderAmount: 10, currency: "RUB" },
  });

  // V1 must not create a buyer. A later reservation cannot discard the
  // payment just because its event has no participant_id.
  const paid = "paid-before-enrollment";
  const receipt = await run(major(paid));
  expect(await db.$count(p.identity, and(eq(p.identity.projectId, request.productId), eq(p.identity.externalId, paid)))).toBe(0);
  expect(await result(partnerOffer(key, "reserve", { ...request, checkoutId: "late", customerExternalId: paid }))).toBe("conflict");
  expect(await run(major(paid))).toEqual(receipt);

  const { reservationId } = await run(partnerOffer(key, "reserve", request));
  expect(await result(major(request.customerExternalId))).toBe("conflict");
  await run(partnerOffer(key, "bind", bind(reservationId, "1000")));
  expect(await result(major(request.customerExternalId))).toBe("conflict");
  await run(partnerOffer(key, "release", release(reservationId)));
  expect(await result(major(request.customerExternalId))).toBe("ok");
  expect(await result(partnerOffer(key, "reserve", { ...request, checkoutId: "later" }))).toBe("conflict");

  const customerExternalId = "racing";
  const race = await Promise.all([result(major(customerExternalId)),
    result(partnerOffer(key, "reserve", { ...request, checkoutId: "race", customerExternalId }))]);
  expect(race.sort()).toEqual(["conflict", "ok"]);
});

// Import preserves the V1 body and order, not a proven transport or buyer.
async function historicalPurchase(projectId: string, userId: string, orderAmount: number,
  referral?: { programId: string; codeId: string; referrerId: string; appliedCode: string }) {
  const id = `${projectId}-${userId}`;
  await db.transaction(async tx => {
    const { sourceNamespaceId } = await lockOrder(tx, projectId, id);
    const definition = await definitionId(tx, projectId, "purchase");
    if (referral) await tx.insert(p.referral).values({ ...referral, projectId, id, externalId: "other-buyer" });
    await tx.insert(p.event).values({ projectId, id, definitionId: definition, mode: "classic",
      programId: referral?.programId, referralId: referral && id, codeId: referral?.codeId,
      profile: "unknown", transport: "unknown", status: "processed", outcome: "unknown", businessKey: id,
      metadata: { schemaVersion: 1, source: "api", orderId: id, orderAmount, customData: { userId, currency: "RUB" } } });
    await tx.insert(p.purchase).values({ projectId, programId: referral?.programId, id, eventId: id, mode: "classic", sourceNamespaceId,
      resourceType: "order", externalResourceId: id });
  });
  return id;
}

it("unresolved classic payments block first-only previews and reservations despite a clean history declaration", async () => {
  const { key, request, resolve } = await offerFixture(db, world, "unresolved", true);
  const { productId: projectId, customerExternalId } = request;
  const id = await historicalPurchase(projectId, customerExternalId, 0.01);
  expect(await result(partnerOffer(key, "resolve", resolve))).toBe("conflict");
  expect(await result(partnerOffer(key, "reserve", { ...request, paidHistory: "none" }))).toBe("conflict");
  expect(await db.$count(p.reservation, eq(p.reservation.projectId, projectId))).toBe(0);
  expect(await db.$count(p.identity, and(eq(p.identity.projectId, projectId), eq(p.identity.externalId, customerExternalId)))).toBe(0);
  const [event] = await db.select().from(p.event).where(eq(p.event.id, id));
  expect(event).toMatchObject({ transport: "unknown", outcome: "unknown", participantId: null });

  await historicalPurchase(projectId, "zero", 0);
  await run(createPartnerEvent({ kind: "user", workspaceId: key.grant.workspaceId, id: key.issuedBy }, {
    projectId, eventType: "purchase", metadata: { schemaVersion: 1, source: "api", orderId: "manual",
      orderAmount: 10, customData: { userId: "manual" } },
  }));
  for (const buyer of ["zero", "manual", "unrelated"]) {
    expect(await result(partnerOffer(key, "reserve", { ...request, customerExternalId: buyer, checkoutId: buyer }))).toBe("ok");
  }
});

it("unresolved anonymous metadata does not assign another buyer's code use to a recurring offer", async () => {
  const { key, request, resolve, a } = await offerFixture(db, world, "recurring");
  await historicalPurchase(request.productId, request.customerExternalId, 10, {
    programId: request.programId, codeId: a.codeId, referrerId: a.participantId, appliedCode: resolve.code,
  });
  expect(await result(partnerOffer(key, "resolve", resolve))).toBe("ok");
  expect(await result(partnerOffer(key, "reserve", request))).toBe("ok");
});

it("fullPaid: one authenticated invoice, exact stacked commissions, replay after intake closes", async () => {
  const { key, request, bind, settle, release, b } = await offerFixture(db, world, "full", true);
  for (const paidHistory of ["unknown", "paid"]) {
    expect(await result(partnerOffer(key, "reserve", { ...request, paidHistory }))).toBe("conflict");
  }
  const { reservationId } = await run(partnerOffer(key, "reserve", request));
  expect(await result(partnerOffer(key, "reserve", { ...request, checkoutId: "other", codeId: b.codeId }))).toBe("conflict");
  const invoice = bind(reservationId, "1010");
  await run(partnerOffer(key, "bind", invoice));
  expect(await run(partnerOffer(key, "bind", invoice))).toMatchObject({ reservationId, state: "bound" });
  expect(await result(partnerOffer(key, "bind", { ...invoice, invoiceId: "other" }))).toBe("conflict");
  expect(await result(partnerOffer(key, "settle", settle(reservationId, "1000")))).toBe("conflict");
  const input = settle(reservationId, "1010");
  const receipt = await run(partnerOffer(key, "settle", input));
  expect(receipt.purchase?.rewards.map(r => r.amountMinor)).toEqual(["101", "51"]);
  await db.update(p.offerAdmission).set({ enabled: false }).where(eq(p.offerAdmission.projectId, key.grant.projectId));
  expect(await run(partnerOffer({ ...key, id: "rotated" }, "settle", input))).toEqual({ ...receipt, duplicate: true });
  expect(await result(partnerOffer(key, "release", release(reservationId)))).toBe("conflict");
  expect(await db.$count(p.firstClaim, eq(p.firstClaim.projectId, key.grant.projectId))).toBe(1);
  expect(await db.$count(p.commission, eq(p.commission.projectId, key.grant.projectId))).toBe(2);
  expect(await db.select().from(p.purchase).where(eq(p.purchase.projectId, request.productId))).toMatchObject([
    { eventId: receipt.purchase!.eventId, paidMinor: 1010n, currency: "RUB", resourceType: "invoice", externalResourceId: "invoice" },
  ]);
});

it("racing reservations and invoices: no timeout release or reuse of a closed invoice", async () => {
  const { key, request, b, bind, release, settle } = await offerFixture(db, world, "races");
  const race = await Promise.all(["x", "y"].map(checkoutId => result(partnerOffer(key, "reserve", { ...request, checkoutId }))));
  expect(race.sort()).toEqual(["conflict", "ok"]);
  const [a] = await db.select().from(p.reservation).where(and(eq(p.reservation.projectId, request.productId), eq(p.reservation.codeId, request.codeId)));
  const other = await run(partnerOffer(key, "reserve", { ...request, checkoutId: "b", codeId: b.codeId }));
  const ids = [a!.id, other.reservationId];
  const bound = await Promise.all(ids.map(id => result(partnerOffer(key, "bind", bind(id, "5")))));
  const winner = ids[bound.indexOf("ok")]!;
  expect([...bound].sort()).toEqual(["conflict", "ok"]);
  const close = release(winner);
  expect(await result(partnerOffer(key, "release", { ...close, noLiveLink: false }))).toBe("invalid");
  expect(await run(partnerOffer(key, "release", close))).toEqual({ reservationId: winner, state: "released" });
  expect(await result(partnerOffer(key, "release", close))).toBe("ok");
  expect(await result(partnerOffer(key, "settle", settle(winner, "5")))).toBe("conflict");
  expect(await result(partnerOffer(key, "bind", bind(ids[bound.indexOf("conflict")]!, "5")))).toBe("conflict");
  expect(await db.$count(p.application, eq(p.application.projectId, request.productId))).toBe(0);
});

it("closedInvoice: the exact benefit period can consume one final zero invoice instead of a grant", async () => {
  const { key, scope, request, bind, settle } = await offerFixture(db, world, "closedinvoice", false, "grant");
  const periodStart = "2032-01-31T12:00:00.000Z", periodEnd = "2032-02-29T12:00:00.000Z";
  const { reservationId } = await run(partnerOffer(key, "reserve", { ...request, periodStart }));
  const invoice = { ...bind(reservationId, "0"), periodStart, periodEnd };
  expect(await result(partnerOffer(key, "bind", { ...invoice, periodEnd: "2032-03-01T12:00:00.000Z" }))).toBe("conflict");
  expect(await result(partnerOffer(key, "bind", { ...invoice, agreedMinor: "1" }))).toBe("conflict");
  expect(await result(partnerOffer(key, "bind", invoice))).toBe("ok");
  expect(await result(partnerOffer(key, "settle", settle(reservationId, "1")))).toBe("conflict");
  const zero = settle(reservationId, "0");
  const receipt = await run(partnerOffer(key, "settle", zero));
  expect(receipt).toMatchObject({ kind: "zero", duplicate: false, purchase: null });
  expect(await run(partnerOffer(key, "settle", zero))).toEqual({ ...receipt, duplicate: true });
  expect(await result(partnerOffer(key, "grant", { ...scope, reservationId, closedPlanRef: "closed", assignmentId: "grant",
    evidenceId: "assigned", startsAt: periodStart, endsAt: periodEnd }))).toBe("conflict");
  expect(await db.$count(p.application, eq(p.application.projectId, request.productId))).toBe(1);
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, request.productId))).toBe(0);
});

it("closedPlan: neither a trial, wrong duration nor expired entitlement can consume a code", async () => {
  const { key, scope, request, bind } = await offerFixture(db, world, "access", false, "grant");
  const { reservationId } = await run(partnerOffer(key, "reserve", request));
  const input = { ...scope, reservationId, closedPlanRef: "closed", assignmentId: "grant", evidenceId: "plan-assigned",
    startsAt: request.periodStart, endsAt: endsAt(request.periodStart, "P1M") };
  expect(await result(partnerOffer(key, "grant", { ...input, trial: true }))).toBe("invalid");
  expect(await result(partnerOffer(key, "grant", { ...input, endsAt: endsAt(input.startsAt, "P2M") }))).toBe("conflict");
  expect(await result(partnerOffer(key, "bind", bind(reservationId, "0")))).toBe("conflict");
  const receipt = await run(partnerOffer(key, "grant", input));
  expect(receipt).toMatchObject({ kind: "grant", duplicate: false, purchase: null });
  expect(await run(partnerOffer(key, "grant", input))).toEqual({ ...receipt, duplicate: true });
  const old = "2020-01-01T00:00:00Z";
  const other = await run(partnerOffer(key, "reserve", { ...request, checkoutId: "past", customerExternalId: "other", periodStart: old }));
  expect(await result(partnerOffer(key, "grant", { ...input, reservationId: other.reservationId, customerExternalId: "other",
    startsAt: old, endsAt: endsAt(old, "P1M"), assignmentId: "expired" }))).toBe("conflict");
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, request.productId))).toBe(0);
});

it.each(["discount", "commission"] as const)("settles and replays a %s-only program on its own terms", async benefit => {
  const f = await offerFixture(db, world, benefit, false, benefit);
  const quote = await run(partnerOffer(f.key, "resolve", f.resolve));
  expect(quote.buyerOffer).toBe(benefit === "discount");
  expect(quote.accessGrant).toBeNull();
  const { reservationId } = await run(partnerOffer(f.key, "reserve", f.request));
  const [reservation] = await db.select().from(p.reservation).where(eq(p.reservation.id, reservationId));
  expect(reservation?.offer).toEqual(quote);
  await run(partnerOffer(f.key, "bind", f.bind(reservationId, "1000")));
  const payment = f.settle(reservationId, "1000");
  const receipt = await run(partnerOffer(f.key, "settle", payment));
  expect(receipt.purchase?.rewards.map(r => r.amountMinor)).toEqual(benefit === "discount" ? [] : ["100", "50"]);
  expect(await run(partnerOffer(f.key, "settle", payment))).toEqual({ ...receipt, duplicate: true });
  expect(await db.$count(p.commission, eq(p.commission.projectId, f.scope.productId))).toBe(benefit === "discount" ? 0 : 2);
});
