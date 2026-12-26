import { partnerSchema as p, schema, settlementSchema as s } from "@refref/coredb";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { expect, it, onTestFinished } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

it("decisionIsNotPayment: live admins can revise approval, never pay linked cash or edit a delivered coupon", async () => {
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
  await db.insert(p.owner).values({ projectId, participantId, userId: world.users.memberA.userId, verifiedBy: userId, evidence: "test attestation" });
  await db.insert(p.eventDefinition).values({ id: "signup", type: "signup", name: "Signup" });
  await db.insert(p.event).values({ id: "signup", projectId, programId, participantId, definitionId: "signup", mode: "classic",
    profile: "partner", transport: "web", outcome: "processed", ruleSnapshot: { revision: 1, rules: [] } });
  const fact = { projectId, programId, participantId, eventId: "signup", currency: "RUB" };
  await db.insert(p.commission).values([
    { ...fact, id: "cash", type: "cash", initialStatus: "pending_disbursal", amountMinor: 325n },
    { ...fact, id: "coupon", type: "discount", initialStatus: "approved", amountMinor: 1000n },
  ]);
  const decide = (status: string, id = "cash", project = projectId) => app.inject({
    ...consoleRequest("partner.commissionDecision", { workspaceId, projectId: project }, { id, status }), headers,
  });
  const give = (id: string) => app.inject({ ...consoleRequest("partner.commissionDisburse", { workspaceId, projectId }, { id }), headers });
  for (const status of ["approved", "pending_disbursal", "rejected", "approved"]) {
    const response = await decide(status);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: "cash", status, disbursedAt: null, payoutManaged: true });
  }
  expect(await client`SELECT available_minor::text FROM partner.wallet_state(${projectId},${participantId},'RUB')`)
    .toMatchObject([{ available_minor: "325" }]);
  expect((await decide("disbursed")).statusCode).toBe(400);
  expect((await decide("arbitrary")).statusCode).toBe(400);
  expect((await decide("rejected", "cash", world.p2.projectId)).statusCode).toBe(404);
  expect((await give("cash")).statusCode).toBe(403);
  expect((await give("coupon")).json()).toMatchObject({ status: "disbursed", payoutManaged: false, disbursedAt: expect.any(String) });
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
