import { appsV1ErrorSchema, consoleContracts, type ConsoleOperation } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { acceptClassic, intakeEvent } from "@refref/referral";
import { Effect } from "effect";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { assert, expect, it, onTestFinished } from "vitest";
import type { z } from "zod";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { portalSales, publishFixture } from "../../../packages/referral/test/partner-portal-fixture.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest, requestId } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test";

async function fixture(name: string) {
  const cluster = await startPostgres();
  onTestFinished(() => cluster.close());
  const client = await migratedDatabase(cluster, name);
  const world = await createTenantWorld(client);
  const db = drizzle(client, { schema });
  const app = await buildApp({ db, sendEmail: testEmailSender,
    env: parseEnv({ NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
      CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
      DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false" }) });
  onTestFinished(async () => { await app.close(); });
  const { workspaceId, projectId, programId, refereeParticipantId: participantId } = world.p2;
  const session = await signUpVerified(app, { headers: { origin },
    payload: { email: "admin@directory.test", password: "synthetic-test-password", name: "Admin" } });
  const userId = session.json<{ user: { id: string } }>().user.id;
  await db.insert(schema.workspaceMember).values({ workspaceId, userId, role: "admin" });
  const headers = { origin, cookie: session.cookies.map(({ name, value }) => `${name}=${value}`).join("; "), "x-refref-user": userId };
  const send = (op: ConsoleOperation, body: Record<string, unknown>, target = projectId, source = origin) =>
    app.inject({ ...consoleRequest(op, { workspaceId, projectId: target }, body), headers: { ...headers, origin: source } });
  const json = async <Op extends ConsoleOperation>(op: Op, body: Record<string, unknown>, target = projectId) => {
    const response = await send(op, body, target);
    expect(response.statusCode).toBe(200);
    // Keep dates and minor units in their JSON wire form, before the contract codecs run.
    return response.json<z.input<(typeof consoleContracts)[Op]["response"]>>();
  };
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: programId, projectId, name: "Beta", mode: "classic",
    templateId: "single-sided", status: "active" });
  return { db, send, json, app, headers, world, projectId, programId, participantId, userId, workspaceId, other: world.p1 };
}

const page = { page: 1, pageSize: 50, sort: "createdAt", direction: "desc" };
const getPage = { ...page, page: "1", pageSize: "50" };
const tied = new Date("2024-02-29T23:59:59.999Z");
const event = { mode: "classic", definitionId: "signup", profile: "partner", transport: "web", outcome: "processed",
  createdAt: tied, ruleSnapshot: { revision: 1, rules: [] } } as const;

it("Строка 251: complete tied pages, literal text, UTC dates and numeric totals never cross projects", async () => {
  const { db, send, json, projectId, programId, participantId, other, userId, workspaceId } = await fixture("directory_pages");
  await db.insert(p.projectPolicy).values({ projectId: other.projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: other.programId, projectId: other.projectId, name: "Beta", mode: "classic",
    templateId: "single-sided", status: "active" });
  const indexes = Array.from({ length: 256 }, (_, i) => String(i).padStart(3, "0"));
  await db.insert(schema.participant).values(indexes.slice(2).map(i => ({ id: `person-${i}`, projectId,
    externalId: `user-${i}`, kind: "individual" as const, name: i >= "250" ? "Old %_" : "Old",
    email: `${i}@example.test`, createdAt: tied, provenance: { principal: "system:seed" as const, operation: "directory" } })));
  await db.insert(p.eventDefinition).values({ id: "signup", type: "signup", name: "New Signup" });
  let inserted = 0;
  for (const size of [0, 50, 51, 250, 251, 256]) {
    if (size) await db.insert(p.event).values(indexes.slice(inserted, size).map(i => ({ ...event, id: `evt-${i}`, projectId, programId,
      participantId: i < "002" ? participantId : `person-${i}`, status: i >= "250" ? "failed" : "pending",
      metadata: { schemaVersion: 1, customData: { privateNote: "NOT_VISIBLE" } } })));
    inserted = size;
    const tail = await json("partner.activity", { ...page, page: Math.max(1, Math.ceil(size / 50)) });
    expect([tail.total, tail.rows.length]).toEqual([size, size === 0 ? 0 : (size - 1) % 50 + 1]);
  }
  const native = await Effect.runPromise(intakeEvent({ kind: "user", workspaceId, id: userId }, {
    projectId, type: "signup", sourceEventId: "Core-Entry", participant: { kind: "individual", externalId: "user-255" },
  }).pipe(Effect.provideService(Database, db)));
  for (const search of ["core-entry", "signup", "255@EXAMPLE", "pending"]) {
    const found = await json("events.directory", { ...page, search });
    expect(found).toMatchObject({ total: 1, rows: [{ id: native.eventId, participantEmail: "255@example.test" }] });
  }
  await db.insert(p.event).values({ ...event, id: "other-event", projectId: other.projectId, programId: other.programId, status: "failed" });
  await db.insert(p.commission).values(indexes.map(i => ({ id: `award-${i}`, projectId, programId,
    participantId: i < "002" ? participantId : `person-${i}`,
    eventId: `evt-${i}`, type: "cash", currency: i >= "254" ? "RUB" : "USD", amountMinor: i === "255" ? 1000n : 200n,
    initialStatus: i === "001" ? "disbursed" : "approved", disbursedAt: i === "001" ? tied : null, createdAt: tied })));
  const ids: string[] = [];
  for (let n = 1; n <= 6; n++) {
    const response = await send("partner.activity", { ...page, page: n });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.body).not.toContain("NOT_VISIBLE");
    const result = consoleContracts["partner.activity"].response.parse(response.json());
    expect([result.rows.length, result.total]).toEqual([n === 6 ? 6 : 50, 256]);
    ids.push(...result.rows.map(row => row.id));
  }
  expect(ids).toEqual(indexes.map(i => `evt-${i}`));
  const filters = { ...page, eventName: "sIgNuP", eventType: "GN", participantEmail: "@example", programName: "bET", status: "failed", programId };
  expect(await json("partner.activity", filters)).toMatchObject({ total: 6,
    rows: indexes.slice(250).map(i => ({ id: `evt-${i}`, eventName: "New Signup" })) });
  expect((await json("partner.activity", { ...filters, referralId: "none" })).total).toBe(0);
  expect(await json("partner.activity", { ...page, page: 99 })).toMatchObject({ rows: [], total: 256 });
  const last = { ...page, sort: "email", direction: "asc", page: 6 };
  const customers = await json("customers.directory", last);
  expect(customers.total).toBe(256);
  expect(customers.rows.slice(0, 4)).toMatchObject(indexes.slice(252).map(i => ({ id: `person-${i}`, email: `${i}@example.test` })));
  const customer = customers.rows[3]!.id;
  expect((await json("participants.getById", { id: customer })).participant).toMatchObject({ id: "person-255", projectId });
  expect(await json("customers.directory", last)).toEqual(customers);
  expect((await json("customers.directory", { ...page, name: "%_", email: "@EXAMPLE", kind: "individual", externalId: "user", createdAt: "2024-02-29" })).total).toBe(6);
  const rubles = consoleContracts["partner.rewards"].response.parse((await send("partner.rewards", {
    ...getPage, rewardType: "as", currency: "ru", status: "PROV", sort: "amount", programId,
  })).json());
  expect(rubles.rows.map(row => row.amountMinor)).toEqual([1000n, 200n]);
  expect(await json("partner.rewards", { ...getPage, participantId: "person-255", eventId: "evt-255" }))
    .toMatchObject({ total: 1, rows: [{ id: "award-255" }] });
  for (const direction of ["asc", "desc"]) {
    const dated = await json("partner.rewards", { ...getPage, sort: "disbursedAt", direction });
    expect(dated.rows.slice(0, 2)).toMatchObject([{ id: "award-001", disbursedAt: tied.toISOString() }, { id: "award-000", disbursedAt: null }]);
  }
  expect((await json("partner.rewards", { ...getPage, sort: "disbursedAt", page: "6" })).rows).toHaveLength(6);
  const breakdown = await json("partner.breakdown", { programId });
  expect(breakdown.recentEvents).toMatchObject(indexes.slice(0, 10).map(i => ({ id: `evt-${i}` })));
  const award = await json("partner.reward", { id: "award-255" });
  expect(award).toMatchObject({ participantId: customer, eventId: "evt-255", amountMinor: "1000" });
  expect(await json("partner.event", { id: award.eventId })).toMatchObject({ participantId: customer, rewardIds: [award.id] });
  expect(breakdown.rewards).toEqual(expect.arrayContaining([
    expect.objectContaining({ currency: "RUB", count: 2, amountMinor: "1200" }),
    expect.objectContaining({ currency: "USD", status: "approved", count: 253, amountMinor: "50600" }),
    expect.objectContaining({ currency: "USD", status: "disbursed", count: 1, amountMinor: "200" }),
  ]));
  expect((await send("partner.event", { id: "other-event" })).statusCode).toBe(404);
  expect((await send("partner.reward", { id: "award-255" }, other.projectId)).statusCode).toBe(404);
  expect((await send("partner.customer", { id: other.referrerParticipantId })).statusCode).toBe(404);
  expect((await send("customers.directory", { ...page, pageSize: 101 })).statusCode).toBe(400);
  expect((await send("customers.directory", { ...page, createdAt: "0000-01-01" })).statusCode).toBe(400);
  expect((await send("events.directory", { ...page, sort: "unknown" })).statusCode).toBe(400);
  expect((await send("rewards.directory", { ...getPage, page: "0" })).statusCode).toBe(400);
  expect((await send("partner.activity", page, projectId, "https://foreign.test")).statusCode).toBe(403);
});

it("Два масштаба: total, top and trend stay scoped without dropping zero referrers", async () => {
  const { db, send, projectId, programId, participantId, other, world, userId } = await fixture("performance");
  await db.insert(p.program).values({ projectId, id: "second", name: "Second", mode: "classic",
    templateId: "double-sided", status: "active" });
  await db.insert(p.referral).values([programId, "second", "second"].map((campaign, index) => ({
    id: `ref-${index}`, externalId: `source-${index}`, referrerId: participantId, projectId, programId: campaign,
  })));
  expect((await send("partner.performance", {})).json()).toMatchObject({ participants: 2, referrals: 3,
    participantTrend: 0, referralTrend: 0, top: [{ id: participantId, referralCount: 3 }, { referralCount: 0 }] });
  expect((await send("partner.performance", { programId })).json()).toMatchObject({ participants: 2, referrals: 1,
    top: [{ id: participantId, referralCount: 1 }, { referralCount: 0 }] });
  expect((await send("partner.performance", { programId: other.programId })).statusCode).toBe(404);
  expect((await send("partner.list", {})).json()).toMatchObject([
    { programId, referralCount: 1 }, { programId: "second", referralCount: 2 },
  ]);
  const rival = world.p2.referrerParticipantId;
  // Put the first pair on opposite sides of the rolling cutoff, within one UTC day of it.
  await db.insert(p.referral).values([720, 719, 24, 24].map((hours, index) => ({
    id: `prior-${index}`, externalId: `source-old-${index}`, referrerId: rival, projectId, programId: "second",
    createdAt: sql`now() - ${hours}::integer * interval '1 hour'`,
  })));
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, userId));
  expect((await send("partner.performance", {})).json()).toMatchObject({ referrals: 7, referralTrend: 500,
    top: [{ id: rival, referralCount: 4 }, { id: participantId, referralCount: 3 }] });
  expect((await send("partner.performance", { programId })).json()).toMatchObject({ referrals: 1, referralTrend: 0,
    top: [{ id: participantId, referralCount: 1 }, { id: rival, referralCount: 0 }] });
  expect((await send("partner.settings", { programId })).statusCode).toBe(403);
  expect((await send("partner.performance", {}, world.p3.projectId)).statusCode).toBe(404);
});

it("Последний день: 251 all-time referrals but only one on leap day, no timezone drift", async () => {
  const { db, send, json, projectId, programId, participantId } = await fixture("performance_dates");
  await db.insert(p.referral).values(Array.from({ length: 251 }, (_, i) => ({
    id: `row-${i}`, externalId: `buyer-${i}`, referrerId: participantId, projectId, programId,
    createdAt: i === 250 ? tied : new Date("2024-03-01T00:00:00Z"),
  })));
  const dates = { startDate: "2024-02-28", endDate: "2024-02-29" };
  const report = (input: Record<string, string>) => json("partner.performance", { programId, ...input });
  expect(await report(dates)).toMatchObject({ referrals: 251,
    series: [{ date: "2024-02-28", referrals: 0 }, { date: "2024-02-29", referrals: 1 }] });
  expect(await report({ startDate: dates.endDate, endDate: dates.endDate })).toMatchObject({
    top: [{ id: participantId, referralCount: 251 }, { referralCount: 0 }],
    series: [{ date: dates.endDate, referrals: 1 }],
  });
  const year = await report({ startDate: "2023-01-01", endDate: "2023-12-31" });
  expect(year.series).toHaveLength(365);
  expect(year.series.every(point => point.referrals === 0)).toBe(true);
  expect((await report({ days: "1" })).series).toHaveLength(1);
  for (const bad of [{ startDate: dates.startDate }, { ...dates, days: "2" }, { ...dates, endDate: "2024-02-31" },
    { startDate: "0000-01-01", endDate: "0000-01-02" },
    { ...dates, startDate: "2024-03-01" }, { days: "366" }, { startDate: "2024-01-01", endDate: "2024-12-31" },
    ...["2024-02-30", "garbage", "2024-01-01T00:00:00Z"].map(startDate => ({ startDate, endDate: "2024-03-01" }))])
    expect((await send("partner.performance", { ...bad, programId })).statusCode).toBe(400);
});

it("Два кода: complete participant counts and vanity are independent of one code's activation", async () => {
  const { db, send, json, projectId, programId, participantId, userId, other } = await fixture("directory_codes");
  const scope = { projectId, programId, participantId };
  await db.insert(p.code).values(["first", "second"].map(code => ({ ...scope, code, id: `id-${code}`, createdAt: tied })));
  await db.insert(p.link).values({ projectId, id: "link", codeId: "id-second", productSlug: "beta", slug: "friend", destination: "https://example.test/" });
  await db.insert(p.eventDefinition).values({ id: "signup", type: "signup", name: "Signup" });
  const all = Array.from({ length: 101 }, (_, n) => String(n));
  await db.insert(p.referral).values(all.map(id => ({ id, projectId, programId, referrerId: participantId,
    name: id === "100" ? null : `Friend ${id}`, email: `${id}@example.test`, externalId: `third-${id}`,
    createdAt: new Date(tied.getTime() + Number(id)) })));
  await db.insert(p.event).values(all.map(id => ({ ...event, ...scope, id })));
  expect((await send("partner.setCodeActive", { codeId: "id-first", isActive: false })).statusCode).toBe(200);
  const result = await json("partner.customer", { id: participantId });
  expect([result.referralCount, result.eventsCount, result.recentReferrals.length]).toEqual([101, 101, 5]);
  expect(result.recentReferrals[0]).toMatchObject({ name: null, email: "100@example.test", externalId: "third-100" });
  expect(result.codes).toMatchObject([{ codeId: "id-first", code: "first", isActive: false },
    { codeId: "id-second", code: "second", isActive: true }]);
  expect(result.links).toMatchObject([{ codeId: "id-second", productSlug: "beta", slug: "friend" }]);
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, userId));
  expect((await send("partner.setCodeActive", { codeId: "id-second", isActive: false })).statusCode).toBe(403);
  expect(await json("partner.customer", { id: participantId })).toEqual(result);
  expect((await send("partner.customer", { id: other.referrerParticipantId })).statusCode).toBe(404);
});

it("Статус без повтора: frozen facts retain exact minor units and reject a manual rewrite or direct payout", async () => {
  const { db, send, other, userId } = await fixture("directory_frozen");
  const { projectId, programId, referrerParticipantId: participantId } = other;
  await publishFixture(db, projectId, programId, userId);
  await db.insert(p.code).values({ id: "winter", projectId, programId, participantId, code: "winter" });
  await portalSales(db, other, "winter");
  const id = "winter-usd";
  const detail = await send("partner.event", { id }, projectId);
  expect(detail.json()).toMatchObject({ schemaVersion: 2, orderId: "order-winter-usd", orderAmountMinor: "9007199254740991",
    currency: "USD", codeValue: "winter" });
  expect(detail.body).not.toContain("referralSnapshot");
  expect((await send("partner.eventStatus", { id, status: "failed", reason: "Wrong mode" }, projectId)).statusCode).toBe(403);
  const target = { id: "winter-start-0" };
  const managed = await send("partner.reward", target, projectId);
  expect(managed.json()).toMatchObject({ status: "approved", payoutManaged: true, disbursedAt: null, legacyDelivery: false });
  expect(managed.body).not.toContain("private-recipient");
  expect((await send("partner.commissionDisburse", target, projectId)).statusCode).toBe(403);
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, userId));
  expect((await send("partner.commissionDecision", { ...target, status: "rejected" }, projectId)).statusCode).toBe(403);
  expect((await send("partner.reward", target, projectId)).json()).toEqual(managed.json());
});

it("Правило без подмены: converting a template then saving it again cannot stack a second coupon silently", async () => {
  const { send, json, programId, participantId, db } = await fixture("directory_conversion");
  const signupDiscount = { type: "discount", amount: 10, unit: "fixed", currency: "USD" };
  const configured = await send("partner.configure", { programId, revision: 1, signupDiscount });
  expect(configured.statusCode).toBe(200);
  const before = await json("partner.get", { programId });
  const [rule] = before.rules;
  assert.isDefined(rule);
  expect(rule.origin).toBe("template");
  const changed = await json("partner.ruleUpdate", { id: rule.id, programId, revision: before.revision,
    config: { ...rule.config, reward: { ...signupDiscount, amount: 7 } } });
  expect((await send("partner.configure", { programId, revision: changed.revision, signupDiscount })).statusCode).toBe(409);
  expect((await json("partner.get", { programId })).rules).toMatchObject([{ id: rule.id, origin: "custom" }]);
  const { eventId } = await json("partner.eventCreate", { eventType: "signup", programId, participantId });
  const result = await json("partner.rewards", { ...getPage, eventId });
  expect(result).toMatchObject({ total: 1, rows: [{ ruleId: rule.id, amountMinor: "700" }] });
  expect(await db.select().from(p.commission).where(eq(p.commission.eventId, eventId)))
    .toMatchObject([{ ruleId: rule.id, amountMinor: 700n }]);
});

it("Правило без подмены · Статус без повтора · Решение или выплата: one issuance survives rule retirement and audited edits", async () => {
  const { db, send, json, projectId, programId, participantId, userId, workspaceId } = await fixture("directory_actions");
  const config = { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee" };
  const cash = { ...config, reward: { type: "cash", amount: 5, currency: "USD" } };
  const bonus = { programId, name: "Bonus", type: "welcome_bonus", config: cash, revision: 1 };
  const first = await json("partner.ruleCreate", bonus);
  const second = await json("partner.ruleCreate", { ...bonus, revision: first.revision, name: "Coupon",
    config: { ...config, reward: { type: "discount", amount: 10, unit: "percent" } } });
  expect((await send("partner.ruleUpdate", { programId, revision: first.revision, id: first.id, name: "Stale" })).statusCode).toBe(409);
  const target = { programId, revision: second.revision, id: first.id };
  expect((await send("partner.ruleUpdate", { ...target, actions: [] })).statusCode).toBe(400);
  const changed = await json("partner.ruleUpdate", { ...target, name: "Cash" });
  const ordered = await json("partner.ruleReorder", { programId, revision: changed.revision,
    ruleOrders: [{ ruleId: first.id, priority: 2 }, { ruleId: second.id, priority: 1 }] });
  const reloaded = await json("partner.get", { programId });
  expect(reloaded.rules).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.id, priority: 2, origin: "custom" }),
    expect.objectContaining({ id: second.id, priority: 1, origin: "custom" }),
  ]));
  const { eventId: id } = await json("partner.eventCreate", { eventType: "signup", programId, participantId,
    metadata: { schemaVersion: 1, source: "api", customData: { note: "NOT_VISIBLE" } } });
  const initial = await json("partner.event", { id });
  expect(initial).toMatchObject({ transport: "web", outcome: "processed" });
  expect(JSON.stringify(initial)).not.toContain("NOT_VISIBLE");
  const awards = await db.select().from(p.commission).where(eq(p.commission.eventId, id));
  expect(awards.filter(row => row.type === "cash").map(row => row.amountMinor)).toEqual([500n]);
  const coupon = awards.find(row => row.type === "discount")!;
  assert(typeof initial.occurredAt === "string");
  const couponCode: unknown = expect.stringMatching(/^REF-[A-Z0-9]{6}$/);
  expect(coupon.metadata).toMatchObject({ couponCode, minPurchaseAmount: 50,
    validUntil: new Date(Date.parse(initial.occurredAt) + 30 * 86_400_000).toISOString() });
  const issued = (await json("partner.reward", { id: coupon.id })).metadata;
  expect(issued).toEqual({ couponCode, minPurchaseAmount: 50,
    validUntil: new Date(Date.parse(initial.occurredAt) + 30 * 86_400_000).toISOString() });
  expect(coupon.metadata).toMatchObject(issued!);
  expect((await json("partner.reward", { id: awards.find(row => row.type === "cash")!.id }))).not.toHaveProperty("metadata");
  const list = await json("partner.rewards", { ...getPage, eventId: id });
  expect(list.rows.find(row => row.id === coupon.id)).not.toHaveProperty("metadata");
  const api = await Effect.runPromise(acceptClassic({ id: "classic-control", issuedBy: userId,
    grant: { projectId, workspaceId, environment: "live", actions: ["classic"], programId: null } },
    "partner", "signup", { productId: projectId, programId, timestamp: tied.toISOString(), payload: { userId: "api-control" } })
    .pipe(Effect.provideService(Database, db)));
  const apiAwards = await db.select().from(p.commission).where(eq(p.commission.eventId, api.eventId));
  const apiCoupon = apiAwards.find(row => row.type === "discount")!;
  expect(apiCoupon.amountMinor).toBe(0n);
  expect(apiCoupon.metadata).not.toHaveProperty("couponCode");
  expect(apiCoupon.metadata).not.toHaveProperty("validUntil");
  expect(await json("partner.reward", { id: apiCoupon.id })).not.toHaveProperty("metadata");
  const off = await json("partner.ruleToggle", { programId, revision: ordered.revision, id: first.id });
  expect(off.isActive).toBe(false);
  expect((await json("partner.ruleRemove", { programId, revision: off.revision, id: second.id })).isActive).toBe(false);
  for (const status of ["failed", "pending", "processed"]) {
    expect((await send("partner.eventStatus", { id, status, reason: `Audit ${status}` })).statusCode).toBe(200);
  }
  const after = await json("partner.event", { id });
  expect(after.rewardIds).toEqual(initial.rewardIds);
  expect(after.rewardIds).toHaveLength(2);
  expect(after.outcome).toBe(initial.outcome);
  expect(after.history[0]).toMatchObject({ actorId: userId, reason: "Audit processed" });
  expect(await json("partner.reward", { id: coupon.id })).toMatchObject({ ruleName: "Coupon", disbursedAt: null, payoutManaged: false, metadata: issued });
  expect((await json("partner.commissionDisburse", { id: coupon.id })).status).toBe("disbursed");
  expect((await send("partner.commissionDisburse", { id: coupon.id })).statusCode).toBe(409);
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, userId));
  expect((await send("partner.eventStatus", { id, status: "failed", reason: "revoked" })).statusCode).toBe(403);
  expect((await send("partner.ruleCreate", bonus)).statusCode).toBe(403);
});

it("member activity and reward pages filter before counting, with stable ties and exact currency groups", async () => {
  const { db, world, other, send, json, projectId, programId: beta, participantId: bob, userId } = await fixture("activity_member");
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, userId));
  const programId = "alpha", participantId = "alice", referralId = "alpha-ref";
  await db.insert(p.projectPolicy).values({ projectId: other.projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values([
    { id: programId, projectId, mode: "classic", name: "Alpha", templateId: "double-sided", status: "active" },
    { id: other.programId, projectId: other.projectId, mode: "classic", name: "Alpha", templateId: "single-sided", status: "active" },
  ]);
  await db.insert(schema.participant).values({ id: participantId, projectId, externalId: "customer-a", kind: "individual",
    email: "alice-new@example.test", name: "Alice", provenance: { principal: "system:seed", operation: "activity" } });
  await db.update(schema.participant).set({ email: "bob-new@example.test" }).where(eq(schema.participant.id, bob));
  await db.insert(p.referral).values({ projectId, programId, id: referralId, externalId: "customer-a",
    referrerId: world.p2.referrerParticipantId });
  await db.insert(p.eventDefinition).values([{ id: "sale", type: "purchase", name: "Purchase" },
    { id: "signup", type: "signup", name: "Signup" }]);
  const scope = { projectId, programId, participantId };
  await db.transaction(async tx => {
    for (const id of ["a", "b", "d"]) {
      await tx.insert(p.event).values({ ...event, ...scope, id, referralId, definitionId: "sale", businessKey: id,
        createdAt: id === "b" ? new Date(tied.getTime() - 1) : tied, status: id === "b" ? "processed" : "pending",
        metadata: { schemaVersion: 1, orderId: id, orderAmount: 1 } });
      await tx.insert(p.purchase).values({ id, projectId, programId, buyerId: participantId, mode: "classic",
        sourceNamespaceId: world.p2.sourceNamespaceId, eventId: id, resourceType: "order", externalResourceId: id });
    }
  });
  await db.insert(p.event).values([
    { ...event, projectId, id: "c", participantId: bob, programId: beta, createdAt: new Date(tied.getTime() + 1) },
    { ...event, projectId: other.projectId, id: "foreign", programId: other.programId, status: "processed" },
  ]);
  const credit = { ...scope, type: "cash", initialStatus: "approved", currency: "RUB" };
  await db.insert(p.commission).values([
    { ...credit, id: "one", amountMinor: 100n }, { ...credit, id: "two", amountMinor: 200n },
    { ...credit, id: "four", amountMinor: 400n, currency: "USD" },
    { ...credit, id: "eight", amountMinor: 800n, initialStatus: "pending_disbursal" },
    { ...credit, id: "sixteen", amountMinor: 1600n, type: "discount",
      metadata: { couponCode: "REF-OLD001", validUntil: "2027-01-21", minPurchaseAmount: 50, privateNote: "private" } },
    { ...credit, id: "paid", amountMinor: 3200n, initialStatus: "disbursed", disbursedAt: tied },
    { ...credit, id: "beta-only", amountMinor: 6400n, programId: beta, currency: "USD" },
    { ...credit, id: "foreign-only", amountMinor: 300n, projectId: other.projectId, programId: other.programId,
      participantId: other.referrerParticipantId },
  ]);
  const byId = async (query: object, ids: string[], total = ids.length) => {
    const result = consoleContracts["partner.activity"].response.parse((await send("partner.activity", { ...page, ...query })).json());
    expect(result.total).toBe(total);
    expect(result.rows.map(row => [row.projectId, row.id])).toEqual(ids.map(id => [projectId, id]));
  };
  await byId({}, ["c", "a", "d", "b"]);
  for (const filter of [{ eventName: "pUrChAsE" }, { eventType: "purchase" }, { referralId }])
    await byId(filter, ["a", "d", "b"]);
  await byId({ eventName: "never recorded" }, []);
  await byId({ status: "processed" }, ["b"]);
  await byId({ participantEmail: "bob-new" }, ["c"]);
  await byId({ programName: "bEtA" }, ["c"]);
  await byId({ eventName: "Purchase", programName: "Alpha", participantEmail: "alice-new", status: "pending", referralId }, ["a", "d"]);
  for (const [direction, order] of [["asc", "badc"], ["desc", "cadb"]] as const)
    for (const [index, id] of [...order].entries()) await byId({ direction, page: index + 1, pageSize: 1 }, [id], 4);
  await byId({ sort: "eventType", direction: "asc" }, ["a", "b", "d", "c"]);
  await byId({ sort: "status" }, ["b", "a", "c", "d"]);
  await byId({ page: 5, pageSize: 1 }, [], 4);
  const amounts = async (query: object, total: number, expected: bigint[]) => {
    const result = consoleContracts["partner.rewards"].response.parse(
      (await send("partner.rewards", { ...getPage, sort: "amount", ...query })).json());
    expect(result.total).toBe(total);
    expect(result.rows.map(row => [row.projectId, row.amountMinor])).toEqual(expected.map(amount => [projectId, amount]));
  };
  await amounts({ page: "2", pageSize: "3", direction: "asc" }, 7, [800n, 1600n, 3200n]);
  await amounts({ currency: "RUB", status: "approved", rewardType: "cash" }, 2, [200n, 100n]);
  const groups = (await json("partner.breakdown", { programId })).rewards;
  expect(groups).toEqual([
    { currency: "RUB", rewardType: "cash", status: "approved", count: 2, amountMinor: "300" },
    { currency: "RUB", rewardType: "cash", status: "disbursed", count: 1, amountMinor: "3200" },
    { currency: "RUB", rewardType: "cash", status: "pending_disbursal", count: 1, amountMinor: "800" },
    { currency: "RUB", rewardType: "discount", status: "approved", count: 1, amountMinor: "1600" },
    { currency: "USD", rewardType: "cash", status: "approved", count: 1, amountMinor: "400" },
  ]);
  expect((await json("partner.reward", { id: "sixteen" })).metadata).toEqual({
    couponCode: "REF-OLD001", validUntil: "2027-01-21", minPurchaseAmount: 50,
  });
  await db.insert(p.commission).values({ ...credit, id: "unknown", amountMinor: null });
  const incomplete = (await json("partner.breakdown", { programId })).rewards;
  expect(incomplete[0]).toEqual({ ...groups[0], count: 3, amountMinor: null });
  expect(incomplete.slice(1)).toEqual(groups.slice(1));
  const denied = await send("partner.breakdown", { programId: other.programId });
  expect(denied.statusCode).toBe(404);
  expect(denied.body).not.toMatch(/total|amountMinor/);
});

it("rejects malformed or forged list and detail scopes and invalid pages without fallback", async () => {
  const { db, app, headers, world, workspaceId, send, projectId, programId, participantId } = await fixture("activity_scope");
  const { workspaceB, p3 } = world;
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, headers["x-refref-user"]));
  await db.insert(p.code).values({ id: "private-code", code: "privatecode", projectId, programId, participantId });
  await db.insert(p.eventDefinition).values({ id: "signup", type: "signup", name: "Signup" });
  await db.insert(p.event).values({ ...event, projectId, programId, id: "private-event", participantId });
  await db.insert(p.commission).values({ id: "private-award", projectId, programId, participantId,
    type: "cash", amountMinor: 300n, currency: "RUB", initialStatus: "approved" });
  for (const op of ["partner.activity", "partner.rewards", "partner.customer"] as const) {
    const fields = op === "partner.customer" ? { id: participantId } : page;
    const route = consoleRequest(op, { workspaceId, projectId }, fields);
    const reject = async (status: number, url = route.url, auth: Record<string, string> = headers) => {
      const result = await app.inject({ ...route, url, headers: auth });
      expect(result.statusCode).toBe(status);
      expect(result.body).not.toMatch(/privatecode|private-event|private-award|"total"|"rows"/);
    };
    await reject(401, route.url, { origin });
    await reject(403, route.url, { ...headers, "x-refref-user": "null" });
    await reject(403, route.url, { ...headers, "x-refref-user": world.users.ownerA.userId });
    await reject(404, route.url.replace(workspaceId, workspaceB));
    await reject(404, route.url.replace(projectId, p3.projectId));
    await reject(404, route.url.replace(projectId, "missing-project"));
    await reject(404, route.url.replace(`/workspaces/${workspaceId}/projects/${projectId}`, ""));
    await reject(404, route.url.replace(`/projects/${projectId}`, ""));
    for (const scope of [null, {}, { workspaceId, projectId }, { workspaceId, projectId, userId: headers["x-refref-user"], unexpected: true }]) {
      const denied = await send(op, { ...fields, scope: route.method === "GET" ? JSON.stringify(scope) : scope });
      expect(denied.statusCode).toBe(400);
      expect(denied.body).not.toMatch(/privatecode|private-event|private-award|"total"|"rows"/);
    }
    if (op !== "partner.customer") {
      for (const [index, size] of [[0, 10], [1.5, 10], [1, 0], [1, 1.5], [1, 101]] as const) {
        const denied = await send(op, { ...page, page: index, pageSize: size });
        expect(denied.statusCode).toBe(400);
        expect(appsV1ErrorSchema.parse(denied.json()).error.code).toBe("VALIDATION_ERROR");
      }
    }
  }
  // An opaque ID containing NUL reaches the database as a bound parameter.
  const marker = "private-server@example.test";
  const failure = await send("partner.activity", { ...page, referralId: `${marker}\u0000` });
  expect(failure.statusCode).toBe(500);
  const errorBody = failure.json<unknown>();
  expect(errorBody).toMatchObject({ error: { code: "INTERNAL_SERVER_ERROR", requestId } });
  expect(failure.body).not.toContain(marker);
  expect(JSON.stringify(errorBody)).not.toContain(marker);
});

it("literal percent, exact code, name, email and IDs find only the selected project's historical customer", async () => {
  const { db, app, headers, world, workspaceId, send, json } = await fixture("activity_customers");
  const projectId = world.p2.sandboxProjectId;
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, headers["x-refref-user"]));
  for (const target of [projectId, world.p1.sandboxProjectId]) {
    const programId = `${target}-history`, participantId = `${target}-old`;
    await db.insert(p.projectPolicy).values({ projectId: target, ingress: "partner", customerKind: "individual" });
    await db.insert(p.program).values({ projectId: target, id: programId, name: "History",
      templateId: "single-sided", mode: "classic", status: "active" });
    await db.insert(schema.participant).values({ projectId: target, id: participantId, name: "Old 100%",
      email: "past@example.test", kind: "individual", externalId: "old-customer", createdAt: tied,
      provenance: { principal: "system:seed", operation: "historical" } });
    await db.insert(p.code).values({ projectId: target, id: `${target}-code`, code: `old${target.slice(0, 2)}`, programId, participantId });
  }
  const id = `${projectId}-old`;
  const route = consoleRequest("customers.directory", { workspaceId, projectId }, page);
  expect((await app.inject({ ...route, headers: { origin } })).statusCode).toBe(401);
  expect((await app.inject({ ...route, headers, url: route.url.replace(`/workspaces/${workspaceId}`, "") })).statusCode).toBe(404);
  for (const filter of [{}, { name: "%" }])
    expect(await json("customers.directory", { ...page, ...filter }, projectId)).toMatchObject({ total: 1, rows: [{ id }] });
  for (const query of ["OLDP2", "Old 100%", "PAST@EXAMPLE.TEST", "old-customer", id])
    expect((await json("partner.search", { query }, projectId)).participants).toMatchObject([{ id }]);
  const foreign = `${world.p1.sandboxProjectId}-old`;
  for (const query of [foreign, "oldp1"]) expect((await json("partner.search", { query }, projectId)).participants).toEqual([]);
  expect((await json("participants.getById", { id }, projectId)).participant).toMatchObject({ id, projectId });
  expect((await send("participants.getById", { id: foreign }, projectId)).statusCode).toBe(404);
  expect((await app.inject({ headers, url: `/apps/v1/partner/projects/${projectId}/summary` })).statusCode).toBe(404);
});
