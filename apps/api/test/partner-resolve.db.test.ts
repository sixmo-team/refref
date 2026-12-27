import { authConfigFromEnv, getAuth, type Auth } from "@refref/auth";
import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import {
  enrollPartnerReferrer, joinProgram, partnerSettings, publishPartnerTerms, rekeyParticipant,
  setPartnerCodeActive, setPartnerSelfService,
} from "@refref/referral";
import { apiKeyPresetPermissions, apiKeyStatements, partnerKeyStatements, type PartnerGrant } from "@refref/types";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantProject, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { createApprovedFixture } from "../../../packages/referral/test/partner-program-fixture.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";

const host = "partner.example.test:4310";
const direct = "classic-api.example.test:4310";
const env = { ...silentProductionEnv, PARTNER_ORIGIN: `https://${host}`,
  CLASSIC_API_ORIGIN: `https://${direct}`, CLASSIC_REFER_ORIGIN: "https://classic-refer.example.test:4310" };
const url = "/tracking/v1/referrals/resolve";
let app: FastifyInstance;
let db: DBType;
let world: TenantWorld;
let auth: Auth;
let close: () => Promise<void>;
let first: Awaited<ReturnType<typeof fixture>>;

const run = <A>(operation: Effect.Effect<A, unknown, Database>) =>
  Effect.runPromise(operation.pipe(Effect.provideService(Database, db)));

function issue(userId: string, grant: PartnerGrant) {
  return auth.api.createApiKey({ body: { name: "Merchant", configId: grant.environment,
    organizationId: grant.workspaceId, userId, ...partnerKeyStatements(grant, userId) } });
}

async function fixture({ projectId, workspaceId }: TenantProject, customerKind: "individual" | "group" = "individual") {
  const id = workspaceId === world.workspaceA ? world.users.adminA.userId : world.users.ownerB.userId;
  const actor = { kind: "user", workspaceId, id } as const;
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind });
  const programId = await createApprovedFixture(db, workspaceId, projectId, id, true);
  const scope = { projectId, programId };
  const ownerUserId = world.users.memberA.userId;
  const owner = await run(enrollPartnerReferrer(actor, { ...scope, ownerUserId,
    externalOwnershipVerified: true, evidence: "Verified independent account" }));
  const grant: PartnerGrant = { ...scope, workspaceId, environment: "live", actions: ["resolve"] };
  const { key } = await issue(id, grant);
  const body = { productId: projectId, programId, code: ` ${owner.code.toUpperCase()} `, customerExternalId: "new-buyer" };
  const preview = (change = {}) => post(key, { ...body, ...change });
  return { actor, scope, ownerUserId, owner, grant, key, body, preview };
}

function post(key: string, payload: object | string, authority = host, type = "application/json") {
  return app.inject({ method: "POST", url, payload, headers: { host: authority, "x-api-key": key,
    "content-type": type, "x-forwarded-host": host } });
}

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_resolve"), { schema });
  world = await createTenantWorld(db.$client);
  auth = getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
  app = await buildApp({ env, db });
  first = await fixture(world.p1);
}, 60_000);
afterAll(async () => {
  try { await app?.close(); } finally { await close?.(); }
});

it("rejectBeforeBody: only the partner host and a live resolve grant reach the F JSON parser", async () => {
  const { actor, key, grant, body, preview } = first;
  const native = await auth.api.createApiKey({ body: { name: "Native", configId: "live", userId: actor.id,
    organizationId: actor.workspaceId, permissions: apiKeyStatements(apiKeyPresetPermissions.full_access) } });
  const classic = await issue(actor.id, { ...grant, programId: null, actions: ["classic"] });
  const purchase = await issue(actor.id, { ...grant, actions: ["purchase"] });
  const sandbox = await issue(actor.id, { ...grant, environment: "sandbox" });
  for (const authority of [direct, "unknown.test"]) expect((await post(key, "{", authority)).statusCode).toBe(404);
  expect((await app.inject({ method: "POST", url: "/v1/referrals/resolve", headers: { host, "x-api-key": key }, payload: body })).statusCode).toBe(404);
  expect((await post("invalid", "{")).statusCode).toBe(401);
  for (const denied of [native, classic, purchase]) expect((await post(denied.key, "{")).statusCode).toBe(403);
  expect((await post(sandbox.key, body)).statusCode).toBe(403);
  expect((await post(sandbox.key, "{")).statusCode).toBe(403);
  expect((await post(key, "{", host, "text/plain")).json()).toEqual({ success: false,
    code: "UNSUPPORTED_MEDIA_TYPE", statusCode: 415, message: "JSON content type required" });
  expect((await post(key, "x".repeat(256 * 1024 + 1))).statusCode).toBe(413);
  for (const payload of ["{", { ...body, code: "vanity-link" }, { ...body, workspaceId: world.workspaceA }]) {
    const invalid = await post(key, payload);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ success: false, code: "INVALID_REQUEST", statusCode: 400, message: expect.any(String) });
  }
  for (const change of [{ productId: world.p2.projectId }, { programId: world.p3.programId }, { programId: "unknown" }]) {
    const denied = await preview(change);
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ success: false, code: "FORBIDDEN", statusCode: 403, message: expect.any(String) });
  }
  const member = eq(schema.workspaceMember.id, world.users.adminA.memberId);
  try {
    await db.update(schema.workspaceMember).set({ role: "member" }).where(member);
    expect((await preview()).statusCode).toBe(403);
    expect((await post(key, "{")).statusCode).toBe(403);
  } finally { await db.update(schema.workspaceMember).set({ role: "admin" }).where(member); }
});

it("returns only the approved F resolution, never creating a buyer, acceptance or financial fact", async () => {
  const { preview, owner, body } = first;
  const counts = () => Promise.all([db.$count(schema.participant), db.$count(p.identity), db.$count(p.acceptance),
    db.$count(p.event), db.$count(p.referral), db.$count(p.purchase), db.$count(p.firstClaim), db.$count(p.commission)]);
  const before = await counts();
  const response = await preview();
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("private, no-store");
  expect(response.json()).toEqual({ productId: body.productId, programId: body.programId, codeId: owner.codeId,
    canonicalCode: owner.code, referrerParticipantId: owner.participantId, calculationVersion: 1, currency: "USD",
    firstPaidOnly: true, buyerDiscount: { kind: "none" }, commission: { basis: "payable_amount", rules: [{
      ruleId: expect.any(String), priority: 100, config: { schemaVersion: 1, trigger: { event: "purchase" },
        participantType: "referrer", conditions: { firstPaidOnly: true },
        reward: { type: "cash", unit: "percent", amount: 10, currency: "USD" } },
    }] } });
  expect((await preview()).json()).toEqual(response.json());
  const missing = await preview({ code: "unknowncode" });
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toEqual({ success: false, code: "REFERRAL_CODE_NOT_FOUND", statusCode: 404, message: "Referral code not found" });
  expect(await counts()).toEqual(before);
});

it("distinguishes inactive codes and dates from withdrawn approval, missing ownership and a banned person", async () => {
  const { actor, scope, owner, ownerUserId, preview } = first;
  const { projectId, programId } = scope;
  const selected = eq(p.program.id, programId);
  const [approved] = await db.select({ approvedBy: p.program.approvedBy, approvedAt: p.program.approvedAt,
    approvedEconomics: p.program.approvedEconomics, endDate: p.program.endDate }).from(p.program).where(selected);
  const revision = sql`${p.program.revision}+1`;
  const inactive = { success: false, code: "REFERRAL_CODE_INACTIVE", statusCode: 422, message: "Referral code is inactive" };
  await db.insert(p.code).values({ id: "unverified", ...scope, participantId: world.p1.referrerParticipantId, code: "unverified" });
  expect((await preview({ code: "unverified" })).json().code).toBe("REFERRAL_CONDITIONS_NOT_MET");
  try {
    await run(setPartnerCodeActive(actor, { projectId, codeId: owner.codeId, isActive: false }));
    expect((await preview()).json()).toEqual(inactive);
    await run(setPartnerCodeActive(actor, { projectId, codeId: owner.codeId, isActive: true }));
    await db.insert(p.accountState).values({ userId: ownerUserId, banned: true, banExpires: new Date(0) });
    expect((await preview()).statusCode).toBe(403);
    await db.delete(p.accountState).where(eq(p.accountState.userId, ownerUserId));
    await db.update(p.program).set({ revision, endDate: new Date(0) }).where(selected);
    expect((await preview()).json()).toEqual(inactive);
    await db.update(p.program).set({ revision, endDate: approved!.endDate, approvedBy: null, approvedAt: null, approvedEconomics: null }).where(selected);
    const denied = await preview();
    expect(denied.statusCode).toBe(422);
    expect(denied.json()).toEqual({ success: false, code: "REFERRAL_CONDITIONS_NOT_MET", statusCode: 422, message: expect.any(String) });
  } finally {
    await db.delete(p.accountState).where(eq(p.accountState.userId, ownerUserId));
    await db.update(p.program).set({ ...approved, revision }).where(selected);
    await run(setPartnerCodeActive(actor, { projectId, codeId: owner.codeId, isActive: true }));
  }
});

it("requires the owner's current acceptance while open and after closing an already accepted program", async () => {
  const { actor, scope, ownerUserId, preview, owner } = await fixture(world.p2);
  async function publish(text: string) {
    const { fingerprint, termsId } = await run(partnerSettings(actor, scope));
    return run(publishPartnerTerms(actor, { ...scope, expectedTermsId: termsId,
      termsFingerprint: fingerprint, confirmReviewedRules: true, body: text.repeat(30) }));
  }
  const initial = await publish("Initial terms. ");
  await run(setPartnerSelfService(actor, { ...scope, enabled: true }));
  expect((await preview()).json().code).toBe("REFERRAL_CONDITIONS_NOT_MET");
  await db.transaction(tx => joinProgram(tx, ownerUserId, scope.programId, initial.termsId));
  expect((await preview()).statusCode).toBe(200);
  await run(setPartnerSelfService(actor, { ...scope, enabled: false }));
  const revised = await publish("Revised terms. ");
  expect((await preview()).json().code).toBe("REFERRAL_CONDITIONS_NOT_MET");
  await db.transaction(tx => joinProgram(tx, ownerUserId, scope.programId, revised.termsId));
  expect((await preview()).statusCode).toBe(200);
  expect((await first.preview({ code: owner.code })).statusCode).toBe(404);
});

it("keeps self and first-payment exclusions on the same participant through rekeys", async () => {
  const { actor, scope, ownerUserId, owner, preview } = first;
  const { projectId } = scope;
  const { sourceNamespaceId, refereeExternalId, refereeParticipantId: buyerId } = world.p1;
  const { codeId, code, participantId } = owner;
  const eventId = "paid";
  await db.transaction(async tx => {
    await tx.insert(p.eventDefinition).values({ id: "order", type: "purchase", name: "Order" });
    await tx.insert(p.referral).values({ id: "ref", ...scope, referrerId: participantId, externalId: refereeExternalId, codeId, appliedCode: code });
    await tx.insert(p.event).values({ id: eventId, ...scope, definitionId: "order", participantId: buyerId,
      referralId: "ref", codeId, mode: "frozen", profile: "partner", transport: "api", outcome: "processed",
      status: "processed", businessKey: "order1", occurredAt: new Date(), metadata: {
        schemaVersion: 2, source: "api", orderId: "order1", orderAmountMinor: 100, currency: "USD",
        referralSnapshot: { schemaVersion: 1, calculationVersion: 1, firstPaidOnly: true,
          attribution: { productId: projectId, programId: scope.programId, codeId, codeValue: code, referrerParticipantId: participantId },
          commission: { basis: null, rules: [] }, pricing: { currency: "USD", baseAmountMinor: 100, discountAmountMinor: 0, payableAmountMinor: 100 } },
      } });
    await tx.insert(p.purchase).values({ id: "payment", ...scope, eventId, buyerId, mode: "frozen", sourceNamespaceId,
      resourceType: "order", externalResourceId: "order1", paidMinor: 100n, currency: "USD", firstPaidOnly: true });
    await tx.insert(p.firstClaim).values({ projectId, buyerId, eventId });
  });
  for (const [externalId, expected] of [[ownerUserId, "REFERRAL_SELF_REFERRAL"], [refereeExternalId, "REFERRAL_NOT_FIRST_PAYMENT"]] as const) {
    const newExternalId = `renamed-${externalId}`;
    await run(rekeyParticipant(actor, { projectId, participant: { kind: "individual", externalId }, newExternalId }));
    for (const customerExternalId of [externalId, newExternalId]) {
      const denied = await preview({ customerExternalId });
      expect(denied.statusCode).toBe(409);
      expect(denied.json()).toEqual({ success: false, statusCode: 409, code: expected, message: expect.any(String) });
    }
  }
  expect((await preview()).statusCode).toBe(200);
});

it("previews a new group without adoption and requires proof for existing groups and mixed buyers", async () => {
  const { actor, preview, scope, ownerUserId } = await fixture(world.p3, "group");
  const { projectId } = scope;
  await run(rekeyParticipant(actor, { projectId, participant: { kind: "individual", externalId: ownerUserId }, newExternalId: "renamed-owner" }));
  for (const customerExternalId of [ownerUserId, "renamed-owner"])
    expect((await preview({ customerExternalId })).json().code).toBe("REFERRAL_SELF_REFERRAL");
  expect((await preview()).statusCode).toBe(200);
  const tenant = { projectId, kind: "group" as const, externalId: "new-buyer" };
  await db.insert(schema.participant).values({ ...tenant, id: "tenant", provenance: { principal: "system:seed", operation: "tenant-world" } });
  expect((await preview()).json().code).toBe("REFERRAL_CONDITIONS_NOT_MET");
  await db.insert(p.identity).values({ ...tenant, participantId: "tenant", origin: "tenant" });
  expect((await preview()).statusCode).toBe(200);
  await db.insert(p.purchaseDomain).values([
    { projectId, id: "native", engine: "native", evidence: "disjoint shop" },
    { projectId, id: "partner", engine: "partner", evidence: "partner orders" },
  ]);
  await db.insert(p.purchaseScope).values([
    { projectId, participantId: world.p3.refereeParticipantId, domainId: "native" },
    { projectId, participantId: "tenant", domainId: "partner" },
  ]);
  await db.update(p.projectPolicy).set({ ingress: "mixed", mixedEvidence: "disjoint scopes" }).where(eq(p.projectPolicy.projectId, projectId));
  expect((await preview({ customerExternalId: "unmapped" })).statusCode).toBe(422);
  expect((await preview()).statusCode).toBe(200);
});

it.each(["banned", "unverified", "service"])("resolve immediately refuses a now %s owner without creating any business records", async reason => {
  const { ownerUserId: userId, preview } = first;
  const person = eq(schema.user.id, userId);
  const counts = () => Promise.all([db.$count(schema.participant), db.$count(p.identity), db.$count(p.referral),
    db.$count(p.event), db.$count(p.acceptance), db.$count(p.purchase), db.$count(p.commission)]);
  expect((await preview()).statusCode).toBe(200);
  const before = await counts();
  try {
    if (reason === "unverified") await db.update(schema.user).set({ emailVerified: false }).where(person);
    else await db.insert(p.accountState).values({ userId, banned: reason === "banned", service: reason === "service" });
    const denied = await preview();
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ success: false, code: "FORBIDDEN" });
    expect(await counts()).toEqual(before);
  } finally {
    if (reason === "unverified") await db.update(schema.user).set({ emailVerified: true }).where(person);
    else await db.delete(p.accountState).where(eq(p.accountState.userId, userId));
  }
});
