import { randomUUID } from "node:crypto";
import { matchesPurchaseAck, minorPurchaseResponseSchema, type FrozenPurchase, type PurchaseAck,
  type ReferralCodeResolution } from "@refref/api-contracts/v1";
import { authConfigFromEnv, getAuth, type Auth } from "@refref/auth";
import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { archivePartnerProgram, createPartnerProgram, enrollPartnerReferrer, getPartnerProgram,
  reviewEconomics, savePartnerProgram } from "@refref/referral";
import { apiKeyPresetPermissions, apiKeyStatements, partnerKeyStatements, type PartnerGrant } from "@refref/types";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { createApprovedFixture } from "../../../packages/referral/test/partner-program-fixture.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";

const host = "partner.example.test:4310";
const direct = "classic-api.example.test:4310";
const env = { ...silentProductionEnv, PARTNER_ORIGIN: `https://${host}`,
  CLASSIC_API_ORIGIN: `https://${direct}`, CLASSIC_REFER_ORIGIN: "https://classic-refer.example.test:4310" };
const timestamp = "2020-03-01T10:00:00Z";
let db: DBType, app: FastifyInstance, auth: Auth, world: TenantWorld, close: () => Promise<void>;
let classic: string, dedicated: string, frozen: FrozenPurchase;

function issue(programId: string | null, actions: PartnerGrant["actions"], { workspaceId, projectId } = world.p1) {
  const userId = world.users.adminA.userId;
  return auth.api.createApiKey({ body: { name: "Merchant", configId: "live", userId, organizationId: workspaceId,
    ...partnerKeyStatements({ workspaceId, projectId, environment: "live", programId, actions }, userId) } });
}
function post(key: string, kind: "signup" | "purchase" | "resolve", payload: object | string,
  authority = host, type = "application/json") {
  const path = kind === "resolve" ? "referrals/resolve" : `track/${kind}`;
  return app.inject({ method: "POST", url: `/tracking/v1/${path}`, payload,
    headers: { host: authority, "x-forwarded-host": host, "x-api-key": key, "content-type": type } });
}
const event = async (id: string) => (await db.select().from(p.event).where(eq(p.event.id, id)))[0]!;
const posted = (id: string) => db.select().from(p.commission).where(eq(p.commission.eventId, id)).orderBy(p.commission.ruleId);
const major = (orderId: string, userId: string, programId?: string) => ({ timestamp, productId: world.p1.projectId,
  programId, payload: { userId, orderId, orderAmount: 200, currency: "USD", productIds: ["item"] } });

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_purchase"), { schema });
  world = await createTenantWorld(db.$client);
  auth = getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
  app = await buildApp({ env, db });
  const { projectId, workspaceId } = world.p1;
  const actor = { kind: "user" as const, id: world.users.adminA.userId, workspaceId };
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const programId = await createApprovedFixture(db, workspaceId, projectId, actor.id, true);
  const owner = await Effect.runPromise(enrollPartnerReferrer(actor, { projectId, programId,
    ownerUserId: world.users.memberA.userId, externalOwnershipVerified: true, evidence: "Verified independent account" })
    .pipe(Effect.provideService(Database, db)));
  classic = (await issue(null, ["classic"])).key;
  dedicated = (await issue(programId, ["resolve", "purchase"])).key;
  const scope = { productId: projectId, programId };
  const userId = "paid-buyer";
  const preview = await post(dedicated, "resolve", { ...scope, code: owner.code, customerExternalId: userId });
  expect(preview.statusCode).toBe(200);
  const { calculationVersion, firstPaidOnly, buyerDiscount, commission, currency } = preview.json<ReferralCodeResolution>();
  const [clock] = await db.execute<{ at: string }>(sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`);
  const acceptedAt = clock!.at;
  frozen = { ...scope, timestamp: acceptedAt, payload: { userId, orderId: "paid-order", orderAmountMinor: 20000, currency,
    customer: { name: "Original", email: "original@example.test" }, referralSnapshot: {
      schemaVersion: 1, acceptedAt, offerVersion: "a".repeat(64), calculationVersion, firstPaidOnly, buyerDiscount, commission,
      attribution: { ...scope, codeId: owner.codeId, codeValue: owner.code, referrerParticipantId: owner.participantId },
      pricing: { currency, planCode: "monthly", priceVersion: "1", baseAmountMinor: 20000, discountAmountMinor: 0,
        payableAmountMinor: 20000, buyerDiscountApplicable: false, buyerDiscountReason: null },
    } } };
}, 60_000);
afterAll(async () => {
  try { await app?.close(); } finally { await close?.(); }
});

it("firstDefinition: concurrent first direct and partner requests share each standard definition", async () => {
  for (const kind of ["signup", "purchase"] as const) {
    const definition = eq(p.eventDefinition.type, kind);
    expect(await db.$count(p.eventDefinition, definition)).toBe(0);
    const responses = await Promise.all([direct, host].map((authority, i) => post(classic, kind,
      kind === "signup" ? { timestamp, productId: world.p1.projectId, payload: { userId: `first-${i}` } } :
        major(`first-order-${i}`, `first-${i}`), authority)));
    const [row] = await db.select().from(p.eventDefinition).where(definition);
    for (const [i, response] of responses.entries()) {
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.json()).toEqual({ success: true, eventId: expect.any(String),
        message: kind === "signup" ? "Signup tracked successfully." : "Purchase tracked successfully." });
      expect(await event(response.json().eventId)).toMatchObject({ definitionId: row!.id, outcome: "processed",
        profile: i === 0 ? "direct" : "partner", transport: "api", mode: "classic" });
    }
  }
});

it("accepts the old trailing-slash POSTs with the same authority, grants and order identity", async () => {
  for (const authority of [direct, host]) {
    const user = `legacy-${authority.split(".")[0]}`;
    const sale = major(`order-${user}`, user);
    for (const kind of ["signup", "purchase"] as const) {
      const payload = kind === "signup" ? { timestamp, productId: world.p1.projectId, payload: { userId: user } } : sale;
      const send = (key: string, origin = authority) => app.inject({ method: "POST",
        url: `/tracking/v1/track/${kind}/`, headers: { host: origin, "x-api-key": key }, payload });
      expect((await send(classic, "foreign.example.test")).statusCode).toBe(404);
      expect((await send("invalid")).statusCode).toBe(401);
      expect((await send(dedicated)).statusCode).toBe(403);
      const accepted = await send(classic);
      expect(accepted.statusCode).toBe(200);
      expect(accepted.headers["cache-control"]).toBe("private, no-store");
      if (kind === "purchase")
        expect((await post(classic, kind, sale, authority)).json().eventId).toBe(accepted.json().eventId);
    }
  }
});
it("rejectBeforeBody: authority, action and shared key quota precede the bounded JSON parser", async () => {
  const native = await auth.api.createApiKey({ body: { name: "Native", configId: "live", userId: world.users.adminA.userId,
    organizationId: world.workspaceA, permissions: apiKeyStatements(apiKeyPresetPermissions.full_access) } });
  const resolve = await issue(frozen.programId, ["resolve"]);
  const { id, key } = await issue(null, ["classic"]);
  for (const kind of ["signup", "purchase"] as const) {
    expect((await post(key, kind, "{", "other.example.test")).statusCode).toBe(404);
    expect((await post("invalid", kind, "{")).statusCode).toBe(401);
    for (const denied of [native.key, resolve.key]) expect((await post(denied, kind, "{")).statusCode).toBe(403);
    expect((await post(dedicated, kind, "{", direct)).statusCode).toBe(403);
    expect((await post(key, kind, "{", host, "text/plain")).statusCode).toBe(415);
    expect((await post(key, kind, "x".repeat(256 * 1024 + 1))).statusCode).toBe(413);
    const invalid = await post(key, kind, "{");
    expect(invalid.json()).toEqual({ success: false, code: "INVALID_REQUEST", statusCode: 400, message: "Invalid request body" });
    expect(invalid.headers["cache-control"]).toBe("private, no-store");
  }
  expect((await post(dedicated, "signup", "{")).statusCode).toBe(403);
  await db.update(schema.requestLimit).set({ count: 119 }).where(eq(schema.requestLimit.key, `partner:key:${id}`));
  expect((await post(key, "signup", "{", direct)).statusCode).toBe(400);
  const limited = await post(key, "purchase", "{");
  expect(limited.statusCode).toBe(429);
  expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
});

it("never downgrades a mixed purchase, crosses grants or accepts a frozen sale on the direct host", async () => {
  const body = major("mixed", "unseen");
  const count = () => Promise.all([db.$count(p.event), db.$count(p.purchase), db.$count(schema.participant)]);
  const before = await count();
  expect((await post(dedicated, "purchase", body)).statusCode).toBe(403);
  expect((await post(dedicated, "purchase", frozen, direct)).statusCode).toBe(403);
  expect((await post(classic, "purchase", { ...body, productId: world.p2.projectId })).statusCode).toBe(403);
  const foreign = await issue("different-program", ["purchase"]);
  expect((await post(foreign.key, "purchase", frozen)).statusCode).toBe(403);
  for (const authority of [direct, host]) {
    expect((await post(classic, "purchase", frozen, authority)).statusCode).toBe(403);
    for (const extra of [{ orderAmountMinor: 0 }, { referralSnapshot: null }, { customer: {} }]) {
      const mixed = { ...body, payload: { ...body.payload, ...extra } };
      expect((await post(classic, "purchase", mixed, authority)).statusCode).toBe(400);
      expect((await post(classic, "signup", mixed, authority)).statusCode).toBe(400);
    }
  }
  expect((await post(dedicated, "purchase", { ...frozen, payload: { ...frozen.payload, orderAmount: 200 } })).statusCode).toBe(400);
  expect(await count()).toEqual(before);
});

async function legacyProgram(programId: string, overflow?: number) {
  const { projectId } = world.p1;
  await db.insert(p.program).values({ id: programId, projectId, templateId: programId, name: programId,
    mode: "classic", status: "active" });
  const rule = (name: string, event: string, participantType: string, reward: object) => ({
    id: `${programId}-${name}`, name, projectId, programId, type: "legacy_bonus", origin: "custom" as const,
    priority: 1, isActive: true, config: { schemaVersion: 1, trigger: { event }, participantType, reward },
  });
  const percent = { type: "discount", unit: "percent", amount: 10, validityDays: 7, minPurchaseAmount: 75 };
  const fixed = { type: "cash", unit: "fixed", amount: 10, currency: "EUR" };
  await db.insert(p.rule).values([
    rule("signup", "signup", "referee", percent), rule("buyer", "purchase", "referee", percent),
    rule("cash", "purchase", "referee", { ...fixed, amount: overflow ?? 10 }), rule("owner", "purchase", "referrer", fixed),
  ]);
}

it("classicEffects: signup attribution follows the host; a major order posts once across both hosts", async () => {
  const programId = "legacy";
  const { projectId, referrerParticipantId } = world.p1;
  await legacyProgram(programId);
  await db.insert(p.code).values({ id: "legacy-code", projectId, programId, code: "reader", participantId: referrerParticipantId });
  for (const authority of [direct, host]) {
    const userId = authority === direct ? "direct-buyer" : "partner-buyer";
    const signup = await post(classic, "signup", { timestamp, productId: projectId, payload: { userId, refcode: " READER " } }, authority);
    expect(signup.statusCode).toBe(200);
    const stored = await event(signup.json().eventId);
    expect(stored).toMatchObject({ programId: authority === direct ? null : programId, referralId: expect.any(String) });
    const grants = await posted(stored.id);
    if (authority === direct) expect(grants).toEqual([]);
    else {
      expect(grants).toMatchObject([{ amountMinor: 0n, initialStatus: "approved" }]);
      expect(grants[0]!.metadata).not.toHaveProperty("couponCode");
    }
    const order = major(`order-${userId}`, userId, programId);
    const paid = await post(classic, "purchase", order, authority);
    expect(paid.statusCode).toBe(200);
    const id = paid.json().eventId;
    const rewards = await posted(id);
    expect(rewards).toMatchObject([
      { ruleId: "legacy-buyer", participantId: stored.participantId, amountMinor: 2000n },
      { ruleId: "legacy-cash", participantId: stored.participantId, amountMinor: 1000n, currency: "EUR" },
      { ruleId: "legacy-owner", participantId: referrerParticipantId, amountMinor: 1000n },
    ]);
    expect(rewards[0]!.metadata).not.toHaveProperty("couponCode");
    const replay = await post(classic, "purchase", { ...order, timestamp: "2021-01-01T00:00:00Z" }, authority === host ? direct : host);
    expect(replay.json()).toEqual(paid.json());
    expect(await posted(id)).toEqual(rewards);
    expect((await event(id)).ruleSnapshot).toMatchObject({ inputTimestamp: timestamp });
  }
});

it.each([-100_000_000, 100_000_000])("classicOutcome: no ACK or partial rewards for %i major overflow", async amount => {
  const programId = `overflow-${amount}`;
  await legacyProgram(programId, amount);
  const order = major(programId, world.p1.refereeExternalId, programId);
  for (const authority of [host, direct]) {
    const response = await post(classic, "purchase", order, authority);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ success: false });
    expect(response.body).not.toContain(String(amount));
  }
  const rows = await db.select().from(p.event).where(eq(p.event.businessKey, programId));
  expect(rows).toMatchObject([{ outcome: "failed" }]);
  expect(await posted(rows[0]!.id)).toEqual([]);
});

it("rejects a foreign rule or a substituted rate under the approved ID before recording a buyer or sale", async () => {
  const { payload } = frozen;
  const snapshot = payload.referralSnapshot;
  const rule = snapshot.commission.rules[0]!;
  const count = () => Promise.all([db.$count(schema.participant), db.$count(p.purchase), db.$count(p.firstClaim), db.$count(p.commission)]);
  const before = await count();
  for (const changed of [{ ...rule, ruleId: "unapproved" },
    { ...rule, config: { ...rule.config, reward: { ...rule.config.reward, amount: 25 } } }]) {
    const referralSnapshot = { ...snapshot, commission: { ...snapshot.commission, rules: [changed] } };
    const response = await post(dedicated, "purchase", { ...frozen, payload: { ...payload, orderId: "forged-order",
      userId: "forged-buyer", referralSnapshot } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "PURCHASE_CONFLICT", success: false });
  }
  expect(await count()).toEqual(before);
});

it("commitThenLostResponse: only a matching V2 retry updates customer details and preserves the historical ACK", async () => {
  const { payload, productId, programId } = frozen;
  const { userId, orderId, referralSnapshot } = payload;
  const { codeId, referrerParticipantId } = referralSnapshot.attribution;
  const rule = referralSnapshot.commission.rules[0]!;
  const first = await post(dedicated, "purchase", frozen);
  expect(first.statusCode).toBe(200);
  expect(first.headers["cache-control"]).toBe("private, no-store");
  const ack = first.json<PurchaseAck>();
  const rewards = await posted(ack.eventId);
  expect(rewards).toMatchObject([{ participantId: referrerParticipantId, amountMinor: 2000n }]);
  const id = rewards[0]!.id;
  expect(ack).toEqual({ success: true, message: "Purchase tracked successfully.", duplicate: false,
    productId, programId, eventId: expect.any(String), orderId, participantId: expect.any(String), referralId: expect.any(String),
    codeId, referrerParticipantId, customerExternalId: userId, rewardIds: [id], rewards: [{ id, ruleId: rule.ruleId,
      participantId: referrerParticipantId, amountMinor: 2000, currency: "USD", type: "cash", config: rule.config }] });
  const profile = () => db.select({ name: schema.participant.name, email: schema.participant.email })
    .from(schema.participant).where(eq(schema.participant.id, ack.participantId));
  expect(await profile()).toEqual([payload.customer]);
  const stored = await event(ack.eventId);
  const [program] = await db.select().from(p.program).where(eq(p.program.id, programId));
  expect(stored).toMatchObject({ mode: "frozen", metadata: { referralSnapshot }, ruleSnapshot: { revision: program!.version } });
  const customer = { name: "Updated", email: "updated@example.test" };
  const retry = await post(dedicated, "purchase", { ...frozen, payload: { ...payload, customer } });
  expect(retry.json()).toEqual({ ...ack, duplicate: true });
  expect(await profile()).toEqual([customer]);
  for (const changed of [{ ...frozen, timestamp: frozen.timestamp.replace("Z", "1Z") },
    { ...frozen, payload: { ...payload, userId: "other-buyer" } },
    { ...frozen, payload: { ...payload, referralSnapshot: { ...referralSnapshot, offerVersion: "b".repeat(64) } } }]) {
    const response = await post(dedicated, "purchase", changed);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ success: false, code: "PURCHASE_CONFLICT", statusCode: 409, message: expect.any(String) });
    expect(await profile()).toEqual([customer]);
  }
  const classicReplay = await post(classic, "purchase", major(orderId, userId), direct);
  expect(classicReplay.statusCode).toBe(409);
  for (const [buyer, code] of [[userId, "REFERRAL_NOT_FIRST_PAYMENT"], [world.users.memberA.userId, "REFERRAL_SELF_REFERRAL"]] as const) {
    const denied = await post(dedicated, "purchase", { ...frozen, payload: { ...payload, orderId: "new-order", userId: buyer } });
    expect(denied.statusCode).toBe(409);
    expect(denied.json().code).toBe(code);
  }
  expect(await event(ack.eventId)).toEqual(stored);
  expect(await posted(ack.eventId)).toEqual(rewards);
  expect(await db.$count(p.firstClaim, eq(p.firstClaim.buyerId, ack.participantId))).toBe(1);
});

it("frozenConsumer: a tenant keeps its RUB receipt after an API restart, not a new account presenting the same order", async () => {
  const { projectId, workspaceId } = world.p2;
  const actor = { kind: "user" as const, id: world.users.adminA.userId, workspaceId };
  const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "group" });
  const { programId, revision } = await run(createPartnerProgram(actor, { projectId, templateId: "double-sided", name: "Accounts" }));
  const scope = { projectId, programId };
  await run(savePartnerProgram(actor, { ...scope, revision, serverTracking: true, firstPaidOnly: true,
    currency: "RUB", basis: "payable_amount", discount: { valueType: "fixed", value: 0.51, currency: "RUB" },
    cash: { valueType: "percentage", value: 50, currency: "RUB" } }));
  const draft = await run(getPartnerProgram(actor, scope));
  const active = await run(reviewEconomics(actor, { ...scope, revision: draft.revision, version: draft.version,
    termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint, reviewedPeriod: draft.period,
    currency: "RUB", basis: "payable_amount", calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true }));
  const owner = await run(enrollPartnerReferrer(actor, { ...scope, ownerUserId: world.users.memberA.userId,
    externalOwnershipVerified: true, evidence: "Verified independent account" }));
  const { key } = await issue(programId, ["resolve", "purchase"], world.p2);
  const userId = randomUUID(), orderId = randomUUID();
  const resolve = { productId: projectId, programId, code: owner.code, customerExternalId: userId };
  const preview = await post(key, "resolve", resolve);
  expect(preview.statusCode).toBe(200);
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, projectId))).toBe(0);
  const { calculationVersion, firstPaidOnly, buyerDiscount, commission, currency } = preview.json<ReferralCodeResolution>();
  const [clock] = await db.$client`SELECT clock_timestamp() AS now`;
  const acceptedAt = new Date(clock!.now as Date).toISOString();
  const customer = { name: "Original", email: `${randomUUID()}@example.test` };
  const purchase: FrozenPurchase = { productId: projectId, programId, timestamp: acceptedAt, payload: {
    userId, orderId, customer, orderAmountMinor: 50, currency,
    referralSnapshot: { schemaVersion: 1, calculationVersion, acceptedAt, firstPaidOnly, offerVersion: "f".repeat(64),
      attribution: { productId: projectId, programId, codeId: owner.codeId, codeValue: owner.code, referrerParticipantId: owner.participantId },
      buyerDiscount, commission, pricing: { currency, planCode: "standard", priceVersion: "v1", baseAmountMinor: 101,
        discountAmountMinor: 51, payableAmountMinor: 50, buyerDiscountApplicable: true, buyerDiscountReason: null } },
  } };
  const first = await post(key, "purchase", purchase);
  expect(first.statusCode).toBe(200);
  const ack = minorPurchaseResponseSchema.parse(first.json());
  expect(matchesPurchaseAck(purchase, ack)).toBe(true);
  expect(ack).toMatchObject({ duplicate: false, customerExternalId: userId, orderId, rewards: [
    { ruleId: commission.rules[0]!.ruleId, participantId: owner.participantId, amountMinor: 25, currency: "RUB" },
  ] });
  expect((await post(key, "resolve", resolve)).json()).toMatchObject({ code: "REFERRAL_NOT_FIRST_PAYMENT" });
  await run(archivePartnerProgram(actor, { ...scope, revision: active.revision }));
  await app.close();
  app = await buildApp({ env, db });

  const other = { ...purchase, payload: { ...purchase.payload, userId: randomUUID(),
    customer: { name: "Replacement", email: `${randomUUID()}@example.test` } } };
  expect((await post(dedicated, "purchase", purchase)).statusCode).toBe(403);
  expect((await post(key, "purchase", other)).json()).toMatchObject({ code: "PURCHASE_CONFLICT" });
  const retries = await Promise.all([post(key, "purchase", purchase), post(key, "purchase", purchase)]);
  for (const retry of retries) {
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ ...ack, duplicate: true });
  }
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, projectId))).toBe(1);
  expect(await db.$count(p.firstClaim, eq(p.firstClaim.projectId, projectId))).toBe(1);
  expect(await db.select().from(p.commission).where(eq(p.commission.projectId, projectId))).toMatchObject([
    { id: ack.rewardIds[0], eventId: ack.eventId, participantId: owner.participantId, amountMinor: 25n, currency: "RUB" },
  ]);
  expect(await db.select().from(schema.participant).where(eq(schema.participant.id, ack.participantId)))
    .toMatchObject([{ ...customer, kind: "group", externalId: userId }]);
});
