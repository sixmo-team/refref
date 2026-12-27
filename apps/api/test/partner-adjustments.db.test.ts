import { authConfigFromEnv, getAuth, type Auth } from "@refref/auth";
import { settlementSchema as s, schema, type DBType } from "@refref/coredb";
import { partnerKeyStatements, type PartnerGrant } from "@refref/types";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { adjustmentFixture } from "../../../packages/referral/test/partner-adjustment-fixture.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";

const host = "partner.example.test:4310", direct = "classic-api.example.test:4310";
let db: DBType, app: FastifyInstance, auth: Auth, close: () => Promise<void>;
let f: Awaited<ReturnType<typeof adjustmentFixture>>, secret: string;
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
  db = drizzle(await migratedDatabase(cluster, "adjustment_api"), { schema });
  f = await adjustmentFixture(db, await createTenantWorld(db.$client), "adjustwire");
  const env = { ...silentProductionEnv, PARTNER_ORIGIN: `https://${host}`, CLASSIC_API_ORIGIN: `https://${direct}`,
    CLASSIC_REFER_ORIGIN: "https://classic-refer.example.test:4310" };
  auth = getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
  app = await buildApp({ env, db });
  secret = await issue(["adjust"]);
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await close?.(); } });

it("adjustmentGrant: one source operation is immutable and only a dedicated key can submit it", async () => {
  expect((await post("adjust", f.debit, await issue(["purchase", "resolve"]))).statusCode).toBe(403);
  expect((await post("adjust", f.debit, secret, direct)).statusCode).toBe(404);
  expect((await post("adjust", { ...f.debit, amountMinor: "0" })).statusCode).toBe(400);
  expect((await post("adjust", { ...f.debit, sourceNamespaceId: "bypass" })).statusCode).toBe(400);
  expect((await post("adjust", { ...f.debit, productId: "other" })).statusCode).toBe(403);
  expect((await post("adjust", { ...f.debit, programId: "other" })).statusCode).toBe(403);
  const pending = await post("adjust", f.debit);
  expect(pending.statusCode).toBe(200);
  expect(pending.json()).toMatchObject({ duplicate: false, state: "pending" });
  expect((await post("adjust", f.debit)).json()).toEqual({ ...pending.json(), duplicate: true });
  for (const change of [{ resourceType: "order" }, { evidenceId: "other" }, { amountMinor: "299" }, { currency: "EUR" }])
    expect((await post("adjust", { ...f.debit, ...change })).statusCode).toBe(409);
  const pay = await issue(f.key.grant.actions);
  const { reservationId } = (await post("reserve", f.request, pay)).json<{ reservationId: string }>();
  expect((await post("bind", f.bind(reservationId, "1010"), pay)).statusCode).toBe(200);
  expect((await post("settle", f.settle(reservationId, "1010"), pay)).statusCode).toBe(200);
  expect((await post("adjust", f.debit)).json()).toEqual({ ...pending.json(), state: "applied", duplicate: true });
  expect(await db.$count(s.commissionDelta, eq(s.commissionDelta.projectId, f.projectId))).toBe(2);
});
