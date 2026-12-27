import { partnerSchema as partner, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import {
  archivePartnerProgram, createPartnerProgram, enrollPartnerReferrer, getPartnerProgram, partnerSettings,
  publishPartnerTerms, recordMinorPurchase, resolveReferralCode, reviewEconomics, savePartnerProgram, setPartnerSelfService,
} from "@refref/referral";
import { apiKeyInventory } from "@refref/types";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test";
const url = "/api/auth/refref/api-keys";
let app: FastifyInstance;
let db: DBType;
let world: TenantWorld;
let close: () => Promise<void>;
let cookie: string;
let userId: string;
let publicProgramId: string;

const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));

async function reviewedProgram(projectId: string, templateId = "single-sided") {
  const actor = { workspaceId: world.workspaceA, id: userId, kind: "user" as const };
  const shell = await run(createPartnerProgram(actor, { projectId, name: "Sales", templateId }));
  const scope = { projectId, programId: shell.programId };
  await run(savePartnerProgram(actor, { ...scope, revision: shell.revision, serverTracking: true,
    basis: "payable_amount", currency: "USD", cash: { valueType: "percentage", value: 10, currency: "USD" } }));
  const review = await run(getPartnerProgram(actor, scope));
  const active = await run(reviewEconomics(actor, { ...scope, version: review.version, revision: review.revision,
    reviewedPeriod: review.period, termsFingerprint: review.termsFingerprint, reviewFingerprint: review.reviewFingerprint,
    currency: "USD", basis: "payable_amount", edgeExamplesApproved: true, ownershipPolicyVerified: true, calculationVersion: 1 }));
  return { actor, scope, active };
}

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_keys"), { schema });
  world = await createTenantWorld(db.$client);
  await db.insert(partner.projectPolicy).values([world.p1.sandboxProjectId, world.p1.projectId, world.p2.projectId]
    .map(projectId => ({ projectId, ingress: "partner" as const, customerKind: "individual" as const })));
  app = await buildApp({ db, sendEmail: testEmailSender, env: parseEnv({
    NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent", DISABLE_SIGN_UP: "false",
    CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
    DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false",
  }) });
  const login = await signUpVerified(app, { headers: { origin }, payload: {
    email: "issuer@keys.test", name: "Issuer", password: "synthetic-test-password",
  } });
  userId = login.json<{ user: { id: string } }>().user.id;
  cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  await db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceA, userId, role: "admin" });
  const { actor, scope } = await reviewedProgram(world.p1.projectId);
  publicProgramId = scope.programId;
  const { fingerprint } = await run(partnerSettings(actor, scope));
  await run(publishPartnerTerms(actor, { ...scope, termsFingerprint: fingerprint, expectedTermsId: null,
    confirmReviewedRules: true, body: "Reviewed terms. ".repeat(20) }));
  await run(setPartnerSelfService(actor, { ...scope, enabled: true }));
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await close?.(); } });

const issue = (change: object, from = origin) => app.inject({ method: "POST", url, headers: { origin: from, cookie },
  payload: { organizationId: world.workspaceA, configId: "live", name: "Merchant", preset: "partner",
    actions: ["classic"], projectId: world.p1.projectId, ...change },
});

it("Ключи по средам: a scoped grant is issued once, listed without its secret and immutable from the browser", async () => {
  const { projectId, sandboxProjectId } = world.p1;
  const programId = publicProgramId;
  const sandbox = await issue({ projectId: sandboxProjectId, configId: "sandbox" });
  expect(sandbox.statusCode).toBe(200);
  expect(sandbox.json()).toMatchObject({ key: expect.stringMatching(/^refref_sandbox_/), expiresAt: null });
  const name = "v".repeat(64);
  const issued = await issue({ name, programId, actions: ["resolve", "purchase"], expiresIn: 63_072_000 });
  expect(issued.statusCode).toBe(200);
  const { id, key } = issued.json<{ id: string; key: string }>();
  expect(key).toMatch(/^refref_live_/);
  const change = await app.inject({ method: "POST", url: "/api/auth/api-key/update", headers: { origin, cookie },
    payload: { keyId: id, configId: "live", metadata: { partnerGrant: { projectId: world.p2.projectId } } },
  });
  expect(change.statusCode).toBe(400);
  const page = await app.inject({ url, headers: { origin, cookie }, query: { organizationId: world.workspaceA } });
  expect(page.body).not.toContain(key);
  expect(page.body).not.toMatch(/metadata|issuedBy/);
  const items = apiKeyInventory.parse(page.json()).items;
  expect(items.find(item => item.id === id)).toMatchObject({ name, permissions: null,
    partnerGrant: { workspaceId: world.workspaceA, projectId, environment: "live", programId, actions: ["resolve", "purchase"] },
  });
  expect(items.find(item => item.configId === "sandbox")?.partnerGrant).toMatchObject({
    projectId: sandboxProjectId, programId: null, actions: ["classic"],
  });
  const revoke = await app.inject({ method: "POST", url: "/api/auth/api-key/delete", headers: { origin, cookie },
    payload: { keyId: id, configId: "live" },
  });
  expect(revoke.statusCode).toBe(200);
  expect(await db.$count(schema.apikey, eq(schema.apikey.id, id))).toBe(0);
});

it.each(["receipt", "evidence"])("issues private frozen checkout keys and permits only historical purchase after archive (%s)", async history => {
  const { actor, scope, active } = await reviewedProgram(world.p2.projectId, history === "receipt" ? "single-sided" : "double-sided");
  const { projectId, programId } = scope;
  const owner = await run(enrollPartnerReferrer(actor, { ...scope, ownerUserId: world.users.memberA.userId,
    externalOwnershipVerified: true, evidence: "Verified seller contract" }));
  const request = (...actions: string[]) => issue({ ...scope, actions });
  async function key(...actions: string[]) {
    const response = await request(...actions);
    expect(response.statusCode).toBe(200);
    const { id } = response.json<{ id: string }>();
    const page = await app.inject({ url, headers: { origin, cookie }, query: { organizationId: actor.workspaceId } });
    const grant = apiKeyInventory.parse(page.json()).items.find(item => item.id === id)?.partnerGrant;
    expect(grant).toMatchObject({ ...scope, actions });
    return { id, grant: grant!, issuedBy: userId };
  }
  expect((await request("landing:read")).statusCode).toBe(403);
  const checkout = await key("resolve", "purchase");
  const user = "buyer";
  const terms = await run(resolveReferralCode(checkout, { productId: projectId, programId, customerExternalId: user, code: owner.code }));
  const { codeId, canonicalCode, referrerParticipantId, currency, calculationVersion, firstPaidOnly, buyerDiscount, commission } = terms;
  const [now] = await db.$client`SELECT clock_timestamp() AS now`;
  const timestamp = new Date(now!.now as Date).toISOString();
  const order = { productId: projectId, programId, timestamp, payload: { userId: user, orderId: history, orderAmountMinor: 100,
    customer: { name: "Buyer", email: "buyer@example.test" }, currency, referralSnapshot: {
      schemaVersion: 1, acceptedAt: timestamp, offerVersion: "a".repeat(64), calculationVersion, firstPaidOnly, buyerDiscount, commission,
      attribution: { productId: projectId, programId, codeId, codeValue: canonicalCode, referrerParticipantId },
      pricing: { currency, planCode: "base", priceVersion: "1", baseAmountMinor: 100, discountAmountMinor: 0,
        payableAmountMinor: 100, buyerDiscountApplicable: false, buyerDiscountReason: null },
    } } };
  const receipt = history === "receipt" ? await run(recordMinorPurchase(checkout, order)) : null;
  if (!receipt) await db.insert(partner.orderEvidence).values({ ...scope, version: active.version, externalId: user,
    orderId: order.payload.orderId, snapshot: order.payload.referralSnapshot, closedAt: new Date(timestamp), evidence: "Approved register" });
  await run(archivePartnerProgram(actor, { ...scope, revision: active.revision }));
  for (const actions of [["resolve"], ["resolve", "purchase"], ["landing:read"], ["settle"]])
    expect((await request(...actions)).statusCode).toBe(403);
  const retry = await key("purchase");
  expect(await run(Effect.flip(resolveReferralCode(retry, { productId: projectId, programId, customerExternalId: user, code: owner.code }))))
    .toMatchObject({ code: "forbidden" });
  const result = await run(recordMinorPurchase(retry, order));
  if (receipt) expect(result).toEqual({ ...receipt, duplicate: true });
  else expect(result).toMatchObject({ duplicate: false, programId, orderId: history });
  expect(await run(Effect.flip(recordMinorPurchase(retry, { ...order, payload: { ...order.payload, orderId: "invented" } }))))
    .toMatchObject({ code: "conflict" });
  expect(await run(partnerSettings(actor, scope))).toMatchObject({ enabled: false, termsId: null, status: "archived" });
  // A later offer is not authority for any new frozen checkout. A lost
  // receipt must remain recoverable even after the merchant rotates the key.
  await db.update(partner.program).set({ mode: "offer", status: "active", revision: active.revision + 2,
    version: active.version + 1 }).where(eq(partner.program.id, programId));
  for (const actions of [["resolve"], ["resolve", "purchase"]]) expect((await request(...actions)).statusCode).toBe(403);
  const rotated = await key("purchase");
  expect(await run(recordMinorPurchase(rotated, order))).toEqual({ ...result, duplicate: true });
  expect(await run(Effect.flip(recordMinorPurchase(rotated, { ...order, payload: { ...order.payload, orderId: "unproven" } }))))
    .toMatchObject({ code: "conflict" });
});

it("does not grant frozen actions against stale review facts or an archive with no accepted orders", async () => {
  const selected = eq(partner.program.id, publicProgramId);
  const [program] = await db.select().from(partner.program).where(selected);
  const { revision, status, endDate } = program!;
  try {
    await db.update(partner.program).set({ endDate: new Date("2100-01-01T00:00:00Z"), revision: revision + 1 }).where(selected);
    for (const actions of [["resolve"], ["purchase"]])
      expect((await issue({ programId: publicProgramId, actions })).statusCode).toBe(403);
    await db.update(partner.program).set({ endDate, status: "archived", revision: revision + 2 }).where(selected);
    expect((await issue({ programId: publicProgramId, actions: ["purchase"] })).statusCode).toBe(403);
  } finally {
    await db.update(partner.program).set({ endDate, status, revision: revision + 3 }).where(selected);
  }
});

it("rejects arbitrary metadata, mixed privileges, cross-project and stale issuer grants without creating keys", async () => {
  const before = await db.$count(schema.apikey);
  const programId = publicProgramId;
  for (const change of [
    { metadata: {} }, { permissions: { intake: ["write"] } }, { actions: ["resolve"] },
    { actions: ["resolve", "classic"], programId }, { actions: ["reserve"], programId },
    { actions: ["purchase"], programId: world.p2.programId }, { configId: "sandbox" },
    { projectId: world.p2.projectId, programId, actions: ["purchase"] }, { projectId: world.p3.projectId }, { projectIds: ["*"] },
    { expiresIn: 0 }, { expiresIn: 63_072_001 },
  ]) expect([400, 403]).toContain((await issue(change)).statusCode);
  expect((await issue({}, "https://foreign.test")).statusCode).toBe(403);
  const actor = and(eq(schema.workspaceMember.userId, userId), eq(schema.workspaceMember.workspaceId, world.workspaceA));
  await db.update(schema.workspaceMember).set({ role: "member" }).where(actor);
  try {
    expect((await issue({})).statusCode).toBe(403);
    expect(await db.$count(schema.apikey)).toBe(before);
  } finally {
    await db.update(schema.workspaceMember).set({ role: "admin" }).where(actor);
  }
});

it("a checkout grant cannot resolve through an unreviewed rate change or a historical purchase-only grant", async () => {
  const { actor, scope, active } = await reviewedProgram(world.p1.projectId, "double-sided");
  const { projectId, programId } = scope;
  const { code } = await run(enrollPartnerReferrer(actor, { ...scope, ownerUserId: world.users.memberA.userId,
    externalOwnershipVerified: true, evidence: "Approved synthetic participant" }));
  const issued = await issue({ ...scope, actions: ["resolve", "purchase"] });
  expect(issued.statusCode).toBe(200);
  const id = issued.json<{ id: string }>().id;
  const page = await app.inject({ url, headers: { origin, cookie }, query: { organizationId: actor.workspaceId } });
  const grant = apiKeyInventory.parse(page.json()).items.find(item => item.id === id)!.partnerGrant!;
  const key = { id, grant, issuedBy: userId };
  const input = { productId: projectId, programId, code, customerExternalId: "buyer" };
  const resolve = () => resolveReferralCode(key, input);
  expect((await run(resolve())).commission.rules).toMatchObject([{ config: { reward: { amount: 10 } } }]);
  const changed = await run(savePartnerProgram(actor, { ...scope, revision: active.revision, serverTracking: true,
    basis: "payable_amount", currency: "USD", cash: { valueType: "percentage", value: 30, currency: "USD" } }));
  expect(changed.status).toBe("pending_approval");
  expect(await run(Effect.flip(resolve()))).toMatchObject({ code: "conflict", reason: "inactive" });
  const review = await run(getPartnerProgram(actor, scope));
  await run(reviewEconomics(actor, { ...scope, version: review.version, revision: review.revision,
    reviewedPeriod: review.period, termsFingerprint: review.termsFingerprint, reviewFingerprint: review.reviewFingerprint,
    currency: "USD", basis: "payable_amount", edgeExamplesApproved: true, ownershipPolicyVerified: true, calculationVersion: 1 }));
  expect((await run(resolve())).commission.rules).toMatchObject([{ config: { reward: { amount: 30 } } }]);
});
