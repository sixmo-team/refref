import { consoleContracts } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { portalSales, publishFixture } from "../../../packages/referral/test/partner-portal-fixture.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test";
let cluster: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => { cluster = await startPostgres(); }, 60_000);
afterAll(async () => { await cluster?.close(); });

async function fixture(name: string) {
  const client = await migratedDatabase(cluster, name);
  const world = await createTenantWorld(client);
  const db = drizzle(client, { schema });
  const app = await buildApp({ db, sendEmail: testEmailSender,
    env: parseEnv({ NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
      CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
      DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false" }) });
  onTestFinished(async () => { await app.close(); });
  const { workspaceA: workspaceId, p2: { projectId, refereeParticipantId: participantId } } = world;
  async function login(role: "admin" | "member") {
    const session = await signUpVerified(app, { headers: { origin },
      payload: { email: `${role}@events.test`, password: "synthetic-test-password", name: role } });
    const userId = session.json<{ user: { id: string } }>().user.id;
    await db.insert(schema.workspaceMember).values({ workspaceId, userId, role });
    return { origin, cookie: session.cookies.map(({ name, value }) => `${name}=${value}`).join("; "), "x-refref-user": userId };
  }
  const admin = await login("admin");
  const send = (op: "partner.eventCreate" | "partner.eventStatus", body: Record<string, unknown>,
    headers: Record<string, string> = admin, target = projectId) => app.inject({
    ...consoleRequest(op, { workspaceId, projectId: target }, body), headers,
  });
  const create = async (data: Record<string, unknown>) => {
    const response = await send("partner.eventCreate", data);
    expect(response.statusCode).toBe(200);
    return consoleContracts["partner.eventCreate"].response.parse(response.json()).eventId;
  };
  const event = async (id: string) => (await db.select().from(p.event).where(eq(p.event.id, id)))[0]!;
  const rewards = (id: string) => db.select().from(p.commission).where(eq(p.commission.eventId, id)).orderBy(p.commission.ruleId);
  return { db, world, projectId, participantId, admin, login, send, create, event, rewards };
}

it("firstDefinition: concurrent first web signups and purchases share one definition per type without seeding", async () => {
  const { db, projectId, create } = await fixture("events_first");
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  expect(await db.select().from(p.eventDefinition)).toEqual([]);
  for (const eventType of ["signup", "purchase"]) {
    const ids = await Promise.all(["one", "two"].map(orderId => create({ eventType,
      ...(eventType === "purchase" && { metadata: { schemaVersion: 1, orderId } }),
    })));
    const definitions = await db.select().from(p.eventDefinition).where(eq(p.eventDefinition.type, eventType));
    expect(definitions).toHaveLength(1);
    const rows = await db.select().from(p.event).where(eq(p.event.definitionId, definitions[0]!.id));
    expect(rows.map(row => row.id).sort()).toEqual(ids.sort());
    for (const row of rows) expect(row).toMatchObject({ transport: "web", outcome: "processed", participantId: null });
  }
  const purchases = await db.select().from(p.purchase);
  expect(purchases.map(row => row.externalResourceId).sort()).toEqual(["one", "two"]);
  expect(await db.select().from(p.commission)).toEqual([]);
});

it("firstDefinition: preserve imported IDs, scope custom triggers and reject forged references and V2", async () => {
  const { db, world, projectId, participantId, admin, login, send, create, event, rewards } = await fixture("events_import");
  const other = world.p1;
  await publishFixture(db, other.projectId, other.programId, admin["x-refref-user"]);
  await db.insert(p.code).values({ projectId: other.projectId, programId: other.programId,
    participantId: other.referrerParticipantId, id: "frozen-code", code: "winter" });
  await portalSales(db, other, "frozen-code");
  const programId = "imported", eventType = "AccountOpened";
  await db.insert(p.eventDefinition).values({ id: "legacy-trigger", type: eventType, name: "Account opened",
    config: { schemaVersion: 1, requiredFields: ["historical"] } });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual",
    customDefinitionIds: ["legacy-trigger"] });
  await db.insert(p.program).values({ id: programId, projectId, templateId: "single-sided", name: "Classic", mode: "classic", status: "active" });
  await db.insert(p.rule).values({ id: "opening", programId, projectId, origin: "custom", name: "Opening", type: "bonus", isActive: true,
    config: { schemaVersion: 1, trigger: { event: eventType }, participantType: "referee", reward: { type: "cash", amount: 5 } } });
  await db.insert(p.referral).values({ id: "unrelated", projectId, programId, externalId: "another-customer",
    referrerId: world.p2.referrerParticipantId });
  const member = await login("member");
  const input = { programId, participantId, eventType };
  const post = (body: Record<string, unknown>) => send("partner.eventCreate", { ...input, ...body });
  expect((await send("partner.eventCreate", input, member)).statusCode).toBe(403);
  expect((await send("partner.eventCreate", input, { origin, cookie: admin.cookie })).statusCode).toBe(403);
  expect((await send("partner.eventCreate", { eventType }, admin, other.projectId)).statusCode).toBe(403);
  expect((await post({ eventType: eventType.toLowerCase() })).statusCode).toBe(403);
  expect((await post({ participantId: other.refereeParticipantId })).statusCode).toBe(404);
  expect((await post({ programId: other.programId })).statusCode).toBe(404);
  expect((await post({ referralId: "ref-frozen-code" })).statusCode).toBe(404);
  expect((await post({ referralId: "unrelated" })).statusCode).toBe(403);
  for (const body of [{ status: "processed" }, { transport: "api" }, { metadata: { schemaVersion: 2 } },
    { metadata: { schemaVersion: 1, orderAmountMinor: 5 } }, { metadata: { schemaVersion: 1, referralSnapshot: {} } },
    { eventType: "purchase" }, { eventType: "purchase", metadata: { schemaVersion: 1, orderId: "x".repeat(201) } },
    { eventType: "purchase", metadata: { schemaVersion: 1, orderId: "x\u0000y" } }])
    expect((await post(body)).statusCode).toBe(400);
  expect(await db.select().from(p.event).where(eq(p.event.projectId, projectId))).toEqual([]);
  const id = await create(input);
  expect(await event(id)).toMatchObject({ definitionId: "legacy-trigger", metadata: { schemaVersion: 1, source: "api" }, transport: "web" });
  expect(await rewards(id)).toMatchObject([{ ruleId: "opening", participantId, amountMinor: 500n, initialStatus: "pending_disbursal" }]);
  const order = await create({ ...input, eventType: "purchase", metadata: { schemaVersion: 1, orderId: "original" } });
  expect((await event(order)).definitionId).toBe("order");
  expect(await rewards(order)).toEqual([]);
  const frozen = "frozen-code-start";
  const accepted = await event(frozen), posted = await rewards(frozen);
  const purchases = await db.select().from(p.purchase).orderBy(p.purchase.id);
  expect((await send("partner.eventCreate", {
    eventType: "purchase", programId: other.programId, participantId: other.refereeParticipantId,
    metadata: { schemaVersion: 1, orderId: "staff-bypass", orderAmount: 10 },
  }, admin, other.projectId)).statusCode).toBe(403);
  for (const status of ["pending", "failed", "processed"]) {
    const patch = { id: frozen, status, reason: "Wrong mode" };
    expect((await send("partner.eventStatus", patch, admin, other.projectId)).statusCode).toBe(403);
  }
  expect(await event(frozen)).toEqual(accepted);
  expect(await rewards(frozen)).toEqual(posted);
  expect(await db.select().from(p.purchase).orderBy(p.purchase.id)).toEqual(purchases);
  expect(await db.select().from(p.eventStatusHistory)).toEqual([]);
});

it("classicEffects: web issuance follows transport, preserves exact metadata and skips only missing recipients", async () => {
  const { db, world, projectId, participantId, create, event, rewards } = await fixture("events_effects");
  const programId = "classic", referrerId = world.p2.referrerParticipantId;
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: programId, projectId, mode: "classic", status: "active", name: "Store", templateId: "single-sided" });
  await db.insert(p.referral).values({ id: "link", projectId, programId, referrerId, externalId: world.p2.refereeExternalId });
  const rule = { projectId, programId, origin: "custom" as const, type: "welcome", isActive: true, name: "Bonus" };
  const config = { schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referee" };
  await db.insert(p.rule).values([
    { ...rule, id: "cash", config: { ...config, participantType: "referrer", reward: { type: "cash", unit: "fixed", amount: 10, currency: "EUR" } } },
    { ...rule, id: "coupon", config: { ...config, reward: { type: "discount", unit: "percent", amount: 10, validityDays: 7, minPurchaseAmount: 75 } } },
  ]);
  for (const [orderId, orderAmount, expected] of [["missing", undefined, 1000n], ["zero", 0, 1000n], ["paid", 200, 2000n]] as const) {
    const metadata = { schemaVersion: 1, source: "api", orderId, ...(orderAmount !== undefined && { orderAmount }),
      productIds: ["sku"], customData: { external: [1, "two"] } };
    const id = await create({ eventType: "purchase", participantId, programId, metadata,
      ...(orderAmount === 200 && { referralId: "link" }) });
    const stored = await event(id);
    expect(stored.metadata).toEqual(metadata);
    expect(stored.transport).toBe("web");
    const rows = await rewards(id);
    const coupon = { ruleId: "coupon", participantId, amountMinor: expected, initialStatus: "approved",
      metadata: { couponCode: expect.stringMatching(/^REF-[A-Z0-9]{6}$/), minPurchaseAmount: 50,
        validUntil: new Date(stored.occurredAt!.getTime() + 30 * 86_400_000).toISOString() } };
    expect(rows).toMatchObject(orderAmount === 200 ? [
      { ruleId: "cash", participantId: referrerId, amountMinor: 1000n, currency: "EUR", initialStatus: "pending_disbursal" }, coupon,
    ] : [coupon]);
  }
});

it("classicOutcome: audited manual status changes never reissue or overwrite a processed order", async () => {
  const { db, world, projectId, participantId, create, admin, login, send, event, rewards } = await fixture("events_audit");
  const member = await login("member"), programId = "classic";
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: programId, projectId, mode: "classic", status: "active", name: "Store", templateId: "single-sided" });
  await db.insert(p.rule).values({ id: "coupon", projectId, programId, type: "bonus", origin: "custom", name: "Coupon", isActive: true,
    config: { schemaVersion: 1, participantType: "referee", trigger: { event: "purchase" }, reward: { type: "discount", amount: 10 } } });
  const metadata = { schemaVersion: 1, orderId: "receipt", reason: "Original", orderAmount: 20 };
  const input = { participantId, eventType: "purchase", programId, metadata };
  const id = await create(input), before = await rewards(id);
  expect(before).toMatchObject([{ amountMinor: 1000n, metadata: { couponCode: expect.stringMatching(/^REF-[A-Z0-9]{6}$/) } }]);
  expect(before[0]!.metadata).not.toHaveProperty("minPurchaseAmount");
  const patch = { id, status: "processed", reason: "Reviewed" };
  expect((await send("partner.eventStatus", { ...patch, status: "failed" }, member)).statusCode).toBe(403);
  expect((await send("partner.eventStatus", patch, member)).statusCode).toBe(403);
  expect((await send("partner.eventStatus", patch, admin, world.p1.projectId)).statusCode).toBe(404);
  expect((await send("partner.eventStatus", { ...patch, reason: "  " })).statusCode).toBe(400);
  expect((await send("partner.eventStatus", { ...patch, outcome: "failed" })).statusCode).toBe(400);
  const actorId = admin["x-refref-user"];
  for (const status of ["processed", "pending", "failed"]) {
    const response = await send("partner.eventStatus", { ...patch, status, reason: `Mark ${status}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id, status });
  }
  const history = await db.select().from(p.eventStatusHistory).orderBy(p.eventStatusHistory.revision);
  expect(history).toMatchObject(["processed", "pending", "failed"].map((toStatus, i) => ({
    projectId, actorId, eventId: id, revision: i + 1, changedAt: expect.any(Date), reason: `Mark ${toStatus}`,
    fromStatus: ["pending", "processed", "pending"][i], toStatus,
  })));
  await db.update(p.program).set({ status: "archived", revision: 2 }).where(eq(p.program.id, programId));
  expect(await Promise.all([create(input), create(input)])).toEqual([id, id]);
  for (const changes of [{ metadata: { ...metadata, reason: "Changed" } }, { participantId: world.p2.referrerParticipantId }])
    expect((await send("partner.eventCreate", { ...input, ...changes })).statusCode).toBe(409);
  expect((await send("partner.eventStatus", { ...patch, status: "failed" })).statusCode).toBe(409);
  expect(await event(id)).toMatchObject({ id, projectId, status: "failed", statusRevision: 3, outcome: "processed", metadata });
  expect(await rewards(id)).toEqual(before);
  expect(await db.select().from(p.purchase)).toHaveLength(1);
});

it("accepts only a manual signup whose project, program, customer and referral agree", async () => {
  const { db, world, projectId, participantId, admin, send, event } = await fixture("events_scope");
  const { p1, p2 } = world;
  for (const project of [p1, p2]) {
    const { projectId, programId, referrerParticipantId: referrerId, refereeExternalId: externalId } = project;
    await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
    await db.insert(p.program).values({ id: programId, projectId, mode: "classic", name: "Store", status: "active", templateId: "single-sided" });
    await db.insert(p.referral).values({ id: `ref-${programId}`, projectId, programId, referrerId, externalId });
  }
  await db.insert(p.program).values({ id: "second", projectId, mode: "classic", name: "Second", status: "active", templateId: "double-sided" });
  await db.insert(p.referral).values({ id: "second-ref", projectId, programId: "second",
    referrerId: p2.referrerParticipantId, externalId: p2.refereeExternalId });
  const input = { programId: p2.programId, participantId, referralId: `ref-${p2.programId}`, eventType: "signup" };
  const submit = (changes = {}, target = projectId) => send("partner.eventCreate", { ...input, ...changes }, admin, target);
  expect((await submit({}, p1.projectId)).statusCode).toBe(404);
  expect((await submit({ programId: p1.programId })).statusCode).toBe(403);
  expect((await submit({ participantId: p1.refereeParticipantId })).statusCode).toBe(404);
  expect((await submit({ referralId: `ref-${p1.programId}` })).statusCode).toBe(404);
  expect((await submit({ referralId: "second-ref" })).statusCode).toBe(403);
  expect(await db.select().from(p.event)).toEqual([]);
  expect(await db.select().from(p.eventDefinition)).toEqual([]);
  const accepted = await submit();
  expect(accepted.statusCode).toBe(200);
  expect(await event(accepted.json().eventId)).toMatchObject({ projectId, programId: input.programId, participantId,
    referralId: input.referralId, transport: "web", outcome: "processed" });
});
