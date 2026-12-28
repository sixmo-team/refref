import { partnerSchema as p, schema } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { adjustPartnerPurchase, partnerOffer } from "@refref/referral";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { expect, it, onTestFinished, vi } from "vitest";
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
  expect((await read("wallet")).json().balances).toContainEqual(expect.objectContaining({
    currency: "RUB", eligibleMinor: "0", availableMinor: "0",
  }));
  expect((await read("wallet", { ...owner, "x-refref-user": operator["x-refref-user"] })).statusCode).toBe(403);
  expect((await app.inject({ url: `${root}/projects/${world.p3.projectId}/wallet`, headers: operator })).statusCode).toBe(404);
  const ownDecision = await app.inject({ ...consoleRequest("partner.commissionDecision", { workspaceId, projectId },
    { id: reward.id, status: "approved" }), headers: owner });
  expect(ownDecision.statusCode).toBe(404);
  const decision = await app.inject({ ...consoleRequest("partner.commissionDecision", { workspaceId, projectId },
    { id: reward.id, status: "approved" }), headers: operator });
  expect(decision.statusCode).toBe(200);
  const historical = { projectId, programId: "legacy", participantId: reward.participantId,
    initialStatus: "approved", type: "cash", currency: "RUB" };
  await db.insert(p.program).values({ id: historical.programId, projectId, name: "Old terms",
    templateId: "double-sided", status: "active", mode: "classic" });
  await db.insert(p.commission).values([
    { ...historical, id: "paid", amountMinor: 500n, initialStatus: "disbursed", disbursedAt: new Date() },
    { ...historical, id: "discount", amountMinor: 900n, type: "discount" },
    { ...historical, id: "dollars", amountMinor: 200n, currency: "USD" },
  ]);
  expect((await read("wallet")).json().balances).toEqual(expect.arrayContaining([
    expect.objectContaining({ currency: "RUB", availableMinor: "100" }),
    expect.objectContaining({ currency: "USD", availableMinor: "200" }),
  ]));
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
  expect((await read("commissions?status=approved&currency=RUB")).json()).toMatchObject({
    items: [{ id: "discount", originalMinor: "900" }, { id: reward.id, netMinor: "70" }], nextCursor: null,
  });
  const ledger = await read(`commissions?status=approved&currency=RUB&programId=${programId}`);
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
  const denied = await request(body, other);
  expect(denied.statusCode).toBe(404);
  expect(denied.body).not.toMatch(/availableMinor|eligibleMinor|reservedMinor/);
  expect((await request({ ...body, participantId: reward.participantId })).statusCode).toBe(400);
  expect((await request(body, { ...owner, cookie: other.cookie })).statusCode).toBe(403);
  const first = await request(body);
  expect(first.statusCode).toBe(200);
  expect((await request(body)).json()).toEqual(first.json());
  expect((await request({ ...body, currency: "USD" })).statusCode).toBe(409);
  expect((await request({ ...body, amountMinor: "11" })).statusCode).toBe(409);
  vi.stubEnv("PAYOUT_MANUAL_EXECUTION_NAMESPACE", "");
  try {
    expect((await app.inject({ ...consoleRequest("partner.payoutClaim", { workspaceId, projectId },
      { id: first.json().id }), headers: operator })).statusCode).toBe(503);
  } finally { vi.unstubAllEnvs(); }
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
  const { audit, ...listed } = queue.json().items[0];
  expect(listed).toEqual(first.json());
  expect(audit).toMatchObject([{ actorId: owner["x-refref-user"], status: "requested" }]);
  expect(history.body).not.toContain("actorId");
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
  const userId = other["x-refref-user"];
  const [partner] = await db.select().from(p.owner).where(eq(p.owner.userId, userId));
  await db.insert(p.commission).values({ ...historical, participantId: partner!.participantId,
    id: "independent", currency: "USD", amountMinor: 325n });
  const unrelated = world.p1;
  await db.insert(schema.workspaceMember).values({ workspaceId: unrelated.workspaceId, userId, role: "admin" });
  await db.update(schema.session).set({ activeOrganizationId: unrelated.workspaceId }).where(eq(schema.session.userId, userId));
  const secrets = consoleRequest("projectSecrets.get", unrelated);
  expect((await app.inject({ ...secrets, headers: other })).statusCode).toBe(200);
  expect((await read("wallet", other)).json().balances).toContainEqual(expect.objectContaining({ currency: "USD", availableMinor: "325" }));
  const foreignQueue = await app.inject({ ...consoleRequest("partner.payouts", { workspaceId: unrelated.workspaceId, projectId }), headers: other });
  expect(foreignQueue.statusCode).toBe(404);
  expect(foreignQueue.body).not.toContain(first.json().id);
  await db.delete(schema.workspaceMember).where(and(eq(schema.workspaceMember.workspaceId, unrelated.workspaceId),
    eq(schema.workspaceMember.userId, userId)));
  const stale = await app.inject({ url: "/api/auth/get-session", headers: other });
  expect(stale.json().session.activeOrganizationId).toBe(unrelated.workspaceId);
  expect((await app.inject({ url: `${root}/memberships`, headers: other })).json()).toMatchObject([{ projectId }]);
  expect((await read("wallet", other)).json().balances).toContainEqual(expect.objectContaining({
    currency: "USD", eligibleMinor: "325", availableMinor: "325",
  }));
  const own = await request({ ...body, currency: "USD", amountMinor: "125", idempotencyKey: "independent" }, other);
  expect(own.statusCode).toBe(200);
  expect(own.json()).toMatchObject({ participantId: partner!.participantId, amountMinor: "125", status: "requested" });
  expect((await read("payouts", other)).json()).toEqual({ items: [own.json()], nextCursor: null });
  expect((await read("wallet", other)).json().balances).toContainEqual(expect.objectContaining({
    currency: "USD", reservedMinor: "125", availableMinor: "200",
  }));
  for (const route of [consoleRequest("program.getAll", unrelated), secrets]) {
    const rejected = await app.inject({ ...route, headers: other });
    expect(rejected.statusCode).toBe(404);
    expect(rejected.body).not.toContain(unrelated.clientSecret);
  }
  expect((await app.inject({ url: `${root}/projects/${unrelated.projectId}/wallet`, headers: other })).statusCode).toBe(404);
  const act = (op: "partner.payoutClaim" | "partner.payoutComplete" | "partner.payoutReject", input: object) =>
    app.inject({ ...consoleRequest(op, { workspaceId, projectId }, { id: first.json().id, ...input }), headers: operator });
  vi.stubEnv("PAYOUT_MANUAL_EXECUTION_NAMESPACE", "private-settlement-account");
  try {
    const assigned = await act("partner.payoutClaim", {});
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json()).toMatchObject({ status: "processing", executionMethod: "manual", provider: "manual", audit: [
      { status: "requested", actorId: owner["x-refref-user"] }, { status: "processing", actorId: operator["x-refref-user"] },
    ] });
    expect((await act("partner.payoutClaim", {})).json()).toEqual(assigned.json());
    expect(assigned.body).not.toContain("private-settlement-account");
    const transfer = { currency: "RUB", amountMinor: "10", completedAt: new Date().toISOString(),
      externalReference: "payment-104", paymentAndNoRefundVerified: true, idempotencyKey: "private-payment-key" };
    for (let i = 0; i < 2; i++) expect((await act("partner.payoutComplete", transfer)).statusCode).toBe(200);
  } finally { vi.unstubAllEnvs(); }
  const receipt = { executionMethod: "manual", provider: "manual", externalReference: "payment-104" };
  const operatorId = operator["x-refref-user"];
  const paid = await list({ status: "completed" });
  expect(paid.json().items).toMatchObject([{ ...receipt, assignedTo: operatorId, audit: [
    { status: "requested", actorId: owner["x-refref-user"] }, { status: "processing", actorId: operatorId },
    { status: "completed", actorId: operatorId },
  ] }]);
  const confirmed = await read("payouts?status=completed");
  expect(confirmed.json().items).toMatchObject([{ ...receipt, assignedTo: null }]);
  expect(confirmed.body).not.toMatch(/actorId|audit/);
  expect((await read("payouts?status=completed", other)).json().items).toEqual([]);
  const rejectedId = page.items[0].id;
  expect((await act("partner.payoutReject", { id: rejectedId, reason: "Wrong account", transferNotExecutedVerified: true })).statusCode).toBe(200);
  const declined = await list({ status: "rejected" });
  expect(declined.json().items[0].audit).toMatchObject([{ status: "requested" }, { status: "rejected", reason: "Wrong account" }]);
  expect((await read("payouts?status=rejected")).body).not.toContain("Wrong account");
  for (const result of [paid, confirmed, declined]) {
    expect(result.headers["cache-control"]).toContain("no-store");
    expect(result.body).not.toMatch(/private-settlement-account|private-payment-key|recipient|evidence|not-a-real-account/i);
  }
  const member = and(eq(schema.workspaceMember.workspaceId, workspaceId), eq(schema.workspaceMember.userId, operator["x-refref-user"]));
  await db.update(schema.workspaceMember).set({ role: "member" }).where(member);
  expect((await list()).statusCode).toBe(403);
  await db.delete(schema.workspaceMember).where(member);
  expect((await list()).statusCode).toBe(404);
  await db.insert(p.accountState).values({ userId: owner["x-refref-user"], banned: true, banExpires: new Date(0) });
  expect((await read("wallet?editRecipient=true")).statusCode).toBe(403);
  expect((await request(body)).statusCode).toBe(403);
}, 60_000);
