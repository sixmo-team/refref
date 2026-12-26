import { partnerSchema as p, schema } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { adjustPartnerPurchase, partnerOffer } from "@refref/referral";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { expect, it, onTestFinished } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { adjustmentFixture } from "../../../packages/referral/test/partner-adjustment-fixture.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

it("payoutVisibility: one invoice, two rules, private recipient, exact adjusted ledger and scoped cursors", async () => {
  const cluster = await startPostgres();
  onTestFinished(() => cluster.close());
  const db = drizzle(await migratedDatabase(cluster, "payout_views"), { schema });
  const world = await createTenantWorld(db.$client);
  const origin = "http://app.test";
  const env = parseEnv({
    NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent", DISABLE_SIGN_UP: "false",
    CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
    DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false",
  });
  const app = await buildApp({ db, env, sendEmail: testEmailSender });
  onTestFinished(() => app.close());
  const f = await adjustmentFixture(db, world, "visible");
  const { projectId, programId } = f;
  const workspaceId = f.key.grant.workspaceId;
  const root = "/apps/v1/partner";
  async function login(name: string) {
    const payload = { email: `${name}@portal.test`, password: "synthetic-test-password", name,
      callbackURL: `${origin}/participant-portal/join/${programId}` };
    const result = await signUpVerified(app, { headers: { origin }, payload });
    expect(result.statusCode).toBe(200);
    const cookie = result.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    return { origin, cookie, "x-refref-user": result.json<{ user: { id: string } }>().user.id };
  }
  const owner = await login("viewer"), other = await login("second"), operator = await login("staff");
  await db.insert(schema.workspaceMember).values({ workspaceId, role: "admin", userId: operator["x-refref-user"] });
  const project = `${root}/projects/${projectId}`;
  const read = (path: string, headers = owner) => app.inject({ url: `${project}/${path}`, headers });
  const codes = (path: string, payload: object, headers = owner) => app.inject({ method: "POST", headers, payload,
    url: `${root}/programs/${programId}/${path}` });
  const join = { termsId: f.request.termsId, acceptRules: true, code: "visible10" };
  const joined = await codes("join", join);
  expect(joined.statusCode).toBe(200);
  const { codeId } = joined.json<{ codeId: string }>();
  const empty = await codes("codes", { code: "empty10" });
  expect(empty.statusCode).toBe(200);
  const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
  const { reservationId } = await run(partnerOffer(f.key, "reserve", { ...f.request, codeId }));
  await run(partnerOffer(f.key, "bind", f.bind(reservationId, "1000")));
  const proof = f.settle(reservationId, "1000");
  const sale = await run(partnerOffer(f.key, "settle", proof));
  const reward = sale.purchase!.rewards[0]!;
  const decision = await app.inject({ ...consoleRequest("partner.commissionDecision", { workspaceId, projectId },
    { id: reward.id, status: "approved" }), headers: operator });
  expect(decision.statusCode).toBe(200);
  expect(await run(adjustPartnerPurchase(f.adjuster, f.debit))).toMatchObject({ state: "applied" });
  const zero = await run(partnerOffer(f.key, "reserve", { ...f.request, codeId: empty.json().codeId, checkoutId: "zero" }));
  await run(partnerOffer(f.key, "bind", f.bind(zero.reservationId, "0", "free")));
  const free = f.settle(zero.reservationId, "0", "free");
  expect(await run(partnerOffer(f.key, "settle", free))).toMatchObject({ kind: "zero", purchase: null });
  const end = new Date(Date.parse(free.confirmedAt) + 1).toISOString();
  const stats = await read(`code-stats?from=${proof.confirmedAt}&to=${end}`);
  expect(stats.json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "empty10", metrics: [] }),
    expect.objectContaining({ codeId, metrics: [{ mode: "offer", currency: "RUB", paidPurchases: 1,
      paidAmountMinor: "1000", adjustedPaidMinor: "-300", netPaidMinor: "700", adjustedMinor: "-45", netMinor: "105",
      approvedMinor: "70", pendingMinor: "35", rejectedMinor: "0", disbursedMinor: "0" }] }),
  ]));
  const ledger = await read("commissions?status=approved&currency=RUB");
  expect(ledger.json()).toMatchObject({ items: [{ id: reward.id, originalMinor: "100", adjustedMinor: "-30", netMinor: "70" }], nextCursor: null });
  expect(ledger.body).not.toMatch(/customerExternalId|evidence|metadata|participantId/i);
  expect((await read("commissions?participantId=not-mine")).statusCode).toBe(400);
  const recipient = { name: "Synthetic payee", details: "not-a-real-account" };
  const body = { recipient, amountMinor: "10", currency: "RUB", idempotencyKey: "retry" };
  const request = (payload: object, headers = owner) => app.inject({ method: "POST", headers, payload, url: `${project}/payouts` });
  for (const path of ["wallet", "wallet?editRecipient=true", "commissions", "payouts"]) {
    expect((await read(path, other)).statusCode).toBe(404);
    expect((await read(path, operator)).statusCode).toBe(404);
  }
  expect((await request(body, other)).statusCode).toBe(404);
  expect((await request({ ...body, participantId: reward.participantId })).statusCode).toBe(400);
  expect((await request(body, { ...owner, cookie: other.cookie })).statusCode).toBe(403);
  const first = await request(body);
  expect(first.statusCode).toBe(200);
  expect((await request(body)).json()).toEqual(first.json());
  expect((await request({ ...body, currency: "USD" })).statusCode).toBe(409);
  expect((await request({ ...body, recipient: { ...recipient, name: "Changed" } })).statusCode).toBe(409);
  const wallet = await read("wallet");
  expect(wallet.json()).toMatchObject({ balances: expect.arrayContaining([expect.objectContaining({ currency: "RUB",
    eligibleMinor: "70", reservedMinor: "10", availableMinor: "60", completedMinor: "0" })]),
    categories: expect.arrayContaining([expect.objectContaining({ status: "approved", type: "cash", netMinor: "70", count: 1 })]) });
  const edit = await read("wallet?editRecipient=true");
  expect(edit.headers["cache-control"]).toBe("private, no-store");
  expect(edit.json().recipient).toEqual(recipient);
  const history = await read("payouts?status=requested");
  expect(history.json()).toEqual({ items: [first.json()], nextCursor: null });
  const list = (filter = {}) => app.inject({ ...consoleRequest("partner.payouts", { workspaceId, projectId }, filter), headers: operator });
  const queue = await list({ participantId: reward.participantId });
  expect(queue.json()).toEqual(history.json());
  expect((await list({ participantId: world.p1.referrerParticipantId })).json()).toEqual({ items: [], nextCursor: null });
  const publicRules = await app.inject({ url: `${root}/rules/${join.termsId}` });
  expect(publicRules.statusCode).toBe(200);
  for (const result of [stats, ledger, wallet, first, history, queue, publicRules]) {
    expect(result.body).not.toContain(recipient.name);
    expect(result.body).not.toContain(recipient.details);
    expect(result.body).not.toMatch(/providedBy|externalReference|executionNamespace|confirmationKey|requestedBy/i);
  }
  for (let i = 0; i < 20; i++) expect((await request({ ...body, idempotencyKey: `part-${i}`, amountMinor: "1" })).statusCode).toBe(200);
  const page = (await read("payouts")).json();
  expect(page.items).toHaveLength(20);
  const cursor = encodeURIComponent(page.nextCursor);
  expect((await read(`payouts?cursor=${cursor}`)).json()).toEqual({ items: [first.json()], nextCursor: null });
  expect((await read(`commissions?cursor=${cursor}`)).statusCode).toBe(400);
  expect((await read(`payouts?currency=USD&cursor=${cursor}`)).statusCode).toBe(400);
  expect((await codes("join", { ...join, code: "second10" }, other)).statusCode).toBe(200);
  expect((await read("payouts", other)).json()).toEqual({ items: [], nextCursor: null });
  expect((await read("commissions", other)).json()).toEqual({ items: [], nextCursor: null });
  expect((await read("wallet?editRecipient=true", other)).json().recipient).toBeNull();
  expect((await read(`payouts?cursor=${cursor}`, other)).statusCode).toBe(400);
  const member = and(eq(schema.workspaceMember.workspaceId, workspaceId), eq(schema.workspaceMember.userId, operator["x-refref-user"]));
  await db.update(schema.workspaceMember).set({ role: "member" }).where(member);
  expect((await list()).statusCode).toBe(403);
  await db.delete(schema.workspaceMember).where(member);
  expect((await list()).statusCode).toBe(404);
  await db.insert(p.accountState).values({ userId: owner["x-refref-user"], banned: true, banExpires: new Date(0) });
  expect((await read("wallet?editRecipient=true")).statusCode).toBe(403);
  expect((await request(body)).statusCode).toBe(403);
}, 60_000);
