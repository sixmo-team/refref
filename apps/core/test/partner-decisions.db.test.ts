import { partnerSchema as p, schema, settlementSchema as s } from "@refref/coredb";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

async function ledger() {
  const cluster = await startPostgres();
  onTestFinished(() => cluster.close());
  const client = await migratedDatabase(cluster, "decisions");
  const world = await createTenantWorld(client);
  const db = drizzle(client, { schema });
  const origin = "http://app.test";
  const app = await buildApp({ db, sendEmail: testEmailSender,
    env: parseEnv({ NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
      CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
      DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false" }) });
  onTestFinished(async () => { await app.close(); });
  const { workspaceId, projectId, programId, referrerParticipantId: participantId } = world.p1;
  const session = await signUpVerified(app, { headers: { origin },
    payload: { email: "admin@decisions.test", password: "synthetic-test-password", name: "Admin" } });
  const userId = session.json<{ user: { id: string } }>().user.id;
  const headers = { origin, cookie: session.cookies.map(({ name, value }) => `${name}=${value}`).join("; "), "x-refref-user": userId };
  await db.insert(schema.workspaceMember).values({ workspaceId, userId, role: "admin" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: programId, projectId, name: "Classic", mode: "classic", templateId: "single-sided", status: "active" });
  const partner = await signUpVerified(app, { headers: { origin },
    payload: { email: "participant@decisions.test", password: "synthetic-test-password", name: "Partner" } });
  const partnerId = partner.json<{ user: { id: string } }>().user.id;
  const personal = { origin, cookie: partner.cookies.map(({ name, value }) => `${name}=${value}`).join("; "), "x-refref-user": partnerId };
  await db.insert(p.owner).values({ projectId, participantId, userId: partnerId, verifiedBy: userId, evidence: "test attestation" });
  await db.insert(p.eventDefinition).values({ id: "signup", type: "signup", name: "Signup" });
  await db.insert(p.event).values({ id: "signup", projectId, programId, participantId, definitionId: "signup", mode: "classic",
    profile: "partner", transport: "web", outcome: "processed", ruleSnapshot: { revision: 1, rules: [] } });
  const fact = { projectId, programId, participantId, eventId: "signup" };
  const scope = { workspaceId, projectId };
  const decide = (status: string, id = "cash", project = projectId) => app.inject({
    ...consoleRequest("partner.commissionDecision", { workspaceId, projectId: project }, { id, status }), headers,
  });
  const give = (id: string) => app.inject({ ...consoleRequest("partner.commissionDisburse", scope, { id }), headers });
  return { app, client, db, world, userId, headers, personal, fact, scope, decide, give };
}

it.each(["RUB", "USD"])("decisionIsNotPayment: live admins can revise approval, never pay linked cash or edit a delivered coupon (%s)", async currency => {
  const { app, client, db, world, userId, headers, fact, scope, decide, give } = await ledger();
  const { projectId, participantId } = fact;
  await db.insert(p.commission).values([
    { ...fact, currency, id: "cash", type: "cash", initialStatus: "pending_disbursal", amountMinor: 325n },
    { ...fact, currency, id: "coupon", type: "discount", initialStatus: "approved", amountMinor: 1000n },
  ]);
  for (const status of ["approved", "pending_disbursal", "rejected", "approved"]) {
    const response = await decide(status);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: "cash", status, disbursedAt: null, payoutManaged: true });
  }
  const balance = () => client`SELECT available_minor::text FROM partner.wallet_state(${projectId},${participantId},${currency})`;
  expect(await balance()).toMatchObject([{ available_minor: "325" }]);
  const list = await app.inject({ ...consoleRequest("partner.rewards", scope,
    { page: 1, pageSize: 10, sort: "amount", direction: "asc" }), headers });
  expect(list.json()).toMatchObject({ total: 2, rows: [
    { id: "cash", rewardType: "cash", amountMinor: "325", currency, status: "approved", payoutManaged: true },
    { id: "coupon", rewardType: "discount", amountMinor: "1000", currency, status: "approved", payoutManaged: false },
  ] });
  expect((await decide("disbursed")).statusCode).toBe(400);
  expect((await decide("arbitrary")).statusCode).toBe(400);
  expect((await decide("rejected", "cash", world.p2.projectId)).statusCode).toBe(404);
  expect((await give("cash")).statusCode).toBe(403);
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, userId));
  expect((await decide("approved")).statusCode).toBe(403);
  expect((await give("coupon")).statusCode).toBe(403);
  await db.update(schema.workspaceMember).set({ role: "admin" }).where(eq(schema.workspaceMember.userId, userId));
  expect((await give("coupon")).json()).toMatchObject({ status: "disbursed", payoutManaged: false, disbursedAt: expect.any(String) });
  expect((await give("coupon")).statusCode).toBe(409);
  expect(await balance()).toMatchObject([{ available_minor: "325" }]);
  expect((await decide("approved", "coupon")).statusCode).toBe(409);
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, userId));
  expect((await decide("rejected")).statusCode).toBe(403);
  await db.delete(schema.workspaceMember).where(eq(schema.workspaceMember.userId, userId));
  expect((await decide("rejected")).statusCode).not.toBe(200);
  expect(await db.select().from(s.payout)).toEqual([]);
  expect(await db.select().from(schema.rewardFulfillment)).toEqual([]);
  expect(await db.select().from(s.commissionDecision).orderBy(s.commissionDecision.commissionId, s.commissionDecision.sequence))
    .toMatchObject(["approved", "pending_disbursal", "rejected", "approved", "disbursed"].map(status => ({ status, actorId: userId })));
});

it.each(["pending_disbursal", "approved"])("preserves the original signed commission through decisions (initially %s)", async initialStatus => {
  const { app, db, personal, fact, decide } = await ledger();
  await db.insert(p.commission).values({ ...fact, id: "debt", type: "cash", currency: "USD", initialStatus, amountMinor: -125n });
  const url = `/apps/v1/partner/projects/${fact.projectId}`;
  if (initialStatus !== "approved") expect((await decide("approved", "debt")).statusCode).toBe(200);
  for (const status of ["pending_disbursal", "approved", "rejected", "approved"]) {
    expect((await decide(status, "debt")).json()).toMatchObject({ id: "debt", status, payoutManaged: true, disbursedAt: null });
    const value = status === "approved" ? "-125" : "0";
    const wallet = await app.inject({ url: `${url}/wallet`, headers: personal });
    expect(wallet.json().balances).toContainEqual(expect.objectContaining({
      currency: "USD", eligibleMinor: value, availableMinor: value, reservedMinor: "0", completedMinor: "0",
    }));
    const history = await app.inject({ url: `${url}/commissions`, headers: personal });
    expect(history.json().items).toMatchObject([{ id: "debt", eventId: "signup", currency: "USD",
      originalMinor: "-125", netMinor: "-125", status }]);
  }
  expect(await db.select().from(p.commission)).toMatchObject([{ id: "debt", amountMinor: -125n, initialStatus }]);
  expect(await db.select().from(s.payout)).toEqual([]);
});

it("protects the same 100 minor before assignment and after completion against both signs of a decision", async () => {
  const { app, db, personal, fact, decide, give, scope, headers } = await ledger();
  const cash = { ...fact, type: "cash", currency: "USD" };
  await db.insert(p.commission).values([
    { ...cash, id: "credit", initialStatus: "approved", amountMinor: 200n },
    { ...cash, id: "debt", initialStatus: "pending_disbursal", amountMinor: -125n },
  ]);
  const root = `/apps/v1/partner/projects/${fact.projectId}`;
  const amount = { amountMinor: "100", currency: "USD" };
  const requested = await app.inject({ method: "POST", url: `${root}/payouts`, headers: personal,
    payload: { ...amount, idempotencyKey: "request", recipient: { name: "Person", details: "Synthetic only" } } });
  expect(requested.json()).toMatchObject({ ...amount, status: "requested" });
  const { id } = requested.json<{ id: string }>();
  const history = async () => (await app.inject({ url: `${root}/commissions`, headers: personal })).json();
  const original = await history();
  expect(original.items).toHaveLength(2);
  vi.stubEnv("PAYOUT_MANUAL_EXECUTION_NAMESPACE", "synthetic");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const status of ["requested", "completed"]) {
    if (status === "completed") {
      const claim = await app.inject({ ...consoleRequest("partner.payoutClaim", scope, { id }), headers });
      expect(claim.json()).toMatchObject({ id, status: "processing" });
      const done = await app.inject({ ...consoleRequest("partner.payoutComplete", scope, {
        ...amount, id, completedAt: new Date().toISOString(), idempotencyKey: "complete", externalReference: "payment-1",
        paymentAndNoRefundVerified: true,
      }), headers });
      expect(done.json()).toMatchObject({ id, status });
    }
    for (const [reward, action] of [["debt", "approved"], ["credit", "rejected"], ["credit", "pending_disbursal"]] as const) {
      expect((await decide(action, reward)).statusCode).toBe(409);
      expect(await history()).toEqual(original);
      expect(await db.select().from(s.commissionDecision)).toEqual([]);
      const wallet = await app.inject({ url: `${root}/wallet`, headers: personal });
      expect(wallet.json().balances).toContainEqual(expect.objectContaining({ currency: "USD",
        eligibleMinor: "200", availableMinor: "100", reservedMinor: status === "requested" ? "100" : "0",
        completedMinor: status === "completed" ? "100" : "0" }));
    }
    expect((await give("credit")).statusCode).toBe(403);
    expect(await db.select().from(s.payout)).toMatchObject([{ id, status }]);
  }
});
