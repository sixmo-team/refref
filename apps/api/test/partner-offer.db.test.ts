import { authConfigFromEnv, getAuth, type Auth } from "@refref/auth";
import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { partnerKeyStatements, type PartnerGrant } from "@refref/types";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { offerFixture } from "../../../packages/referral/test/partner-offer-fixture.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";

const host = "partner.example.test:4310", direct = "classic-api.example.test:4310";
let db: DBType, app: FastifyInstance, auth: Auth, close: () => Promise<void>;
let f: Awaited<ReturnType<typeof offerFixture>>, secret: string;
async function issue(actions: PartnerGrant["actions"]) {
  const { grant, issuedBy } = f.key;
  return (await auth.api.createApiKey({ body: { name: "Offer", configId: "live", userId: issuedBy,
    organizationId: grant.workspaceId, ...partnerKeyStatements({ ...grant, actions }, issuedBy) } })).key;
}
const post = (action: string, payload: object, key = secret, authority = host) => app.inject({
  method: "POST", url: `/tracking/v1/offer/${action}`, headers: { host: authority, "x-api-key": key }, payload,
});
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "offer_api"), { schema });
  f = await offerFixture(db, await createTenantWorld(db.$client), "wire");
  const env = { ...silentProductionEnv, PARTNER_ORIGIN: `https://${host}`, CLASSIC_API_ORIGIN: `https://${direct}`,
    CLASSIC_REFER_ORIGIN: "https://classic-refer.example.test:4310" };
  auth = getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
  app = await buildApp({ env, db });
  secret = await issue(f.key.grant.actions);
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await close?.(); } });

it("partner-only: a frozen key, another product and untrusted extra facts never authorize an offer", async () => {
  const frozen = await issue(["resolve", "purchase"]);
  expect((await post("resolve", f.resolve, frozen)).statusCode).toBe(403);
  expect((await post("resolve", f.resolve, await issue(["resolve"]))).statusCode).toBe(403);
  const previewOnly = await issue(["offer:resolve"]);
  expect((await post("resolve", f.resolve, previewOnly)).statusCode).toBe(200);
  expect((await post("reserve", f.request, previewOnly)).statusCode).toBe(403);
  expect((await post("reserve", f.request, frozen)).statusCode).toBe(403);
  expect((await post("reserve", f.request, secret, direct)).statusCode).toBe(404);
  expect((await post("reserve", { ...f.request, productId: "other" })).statusCode).toBe(403);
  expect((await post("reserve", { ...f.request, programId: "other" })).statusCode).toBe(403);
  expect((await post("reserve", { ...f.request, amountDue: 0 })).statusCode).toBe(400);
  expect((await post("resolve", f.resolve)).json()).toMatchObject({ termsId: f.request.termsId, codeId: f.a.codeId, buyerOffer: true });
});

it("lostResponse: strict money, one complete ACK, and no new intake once disabled", async () => {
  const reserved = await post("reserve", f.request);
  expect(reserved.statusCode).toBe(200);
  const { reservationId } = reserved.json<{ reservationId: string }>();
  const bill = f.bind(reservationId, "1005");
  expect((await post("bind", { ...bill, agreedMinor: 1005 })).statusCode).toBe(400);
  expect((await post("bind", { ...bill, invoiceId: f.request.checkoutId })).statusCode).toBe(409);
  expect((await post("bind", bill)).statusCode).toBe(200);
  expect((await post("settle", f.settle(reservationId, "1005", f.request.checkoutId))).statusCode).toBe(409);
  expect((await post("settle", f.settle(reservationId, "1004"))).statusCode).toBe(409);
  const input = f.settle(reservationId, "1005");
  const original = await post("settle", input);
  expect(original.statusCode).toBe(200);
  expect(original.json()).toMatchObject({ kind: "paid", duplicate: false,
    purchase: { paidMinor: "1005", rewards: [{ amountMinor: "101" }, { amountMinor: "50" }] } });
  await db.update(p.offerAdmission).set({ enabled: false }).where(eq(p.offerAdmission.projectId, f.request.productId));
  expect((await post("settle", input)).json()).toEqual({ ...original.json(), duplicate: true });
  expect((await post("reserve", { ...f.request, checkoutId: "second" })).statusCode).toBe(403);
  expect((await post("release", f.release(reservationId))).statusCode).toBe(409);
  // Exhaust the billing credential, not the IP or the project.
  const { key } = await auth.api.verifyApiKey({ body: { key: secret } });
  await db.update(schema.requestLimit).set({ count: 120 }).where(eq(schema.requestLimit.key, `partner:key:${key!.id}`));
  const limited = await post("settle", input);
  expect(limited.statusCode).toBe(429);
  expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  const alternate = await issue(f.key.grant.actions);
  expect((await post("settle", input, alternate)).json()).toEqual({ ...original.json(), duplicate: true });
});
