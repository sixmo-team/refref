import { consoleContracts, type ConsoleOperation } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { acceptClassic, intakeEvent } from "@refref/referral";
import { Effect } from "effect";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { expect, it, onTestFinished } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { portalSales, publishFixture } from "../../../packages/referral/test/partner-portal-fixture.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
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
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: programId, projectId, name: "Beta", mode: "classic",
    templateId: "single-sided", status: "active" });
  return { db, send, projectId, programId, participantId, userId, workspaceId, other: world.p1 };
}

const page = { page: 1, pageSize: 50, sort: "createdAt", direction: "desc" };
const getPage = { ...page, page: "1", pageSize: "50" };
const tied = new Date("2024-02-29T23:59:59.999Z");
const event = { mode: "classic", definitionId: "signup", profile: "partner", transport: "web", outcome: "processed",
  createdAt: tied, ruleSnapshot: { revision: 1, rules: [] } } as const;

it("Строка 251: complete tied pages, literal text, UTC dates and numeric totals never cross projects", async () => {
  const { db, send, projectId, programId, participantId, other, userId, workspaceId } = await fixture("directory_pages");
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
    const tail = (await send("partner.activity", { ...page, page: Math.max(1, Math.ceil(size / 50)) })).json();
    expect([tail.total, tail.rows.length]).toEqual([size, size === 0 ? 0 : (size - 1) % 50 + 1]);
  }
  const native = await Effect.runPromise(intakeEvent({ kind: "user", workspaceId, id: userId }, {
    projectId, type: "signup", sourceEventId: "Core-Entry", participant: { kind: "individual", externalId: "user-255" },
  }).pipe(Effect.provideService(Database, db)));
  for (const search of ["core-entry", "signup", "255@EXAMPLE", "pending"]) {
    const found = (await send("events.directory", { ...page, search })).json();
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
  expect((await send("partner.activity", filters)).json().total).toBe(6);
  expect((await send("partner.activity", { ...filters, referralId: "none" })).json().total).toBe(0);
  expect((await send("partner.activity", { ...page, page: 99 })).json()).toMatchObject({ rows: [], total: 256 });
  expect((await send("customers.directory", { ...page, page: 6 })).json()).toMatchObject({ total: 256, rows: expect.any(Array) });
  expect((await send("customers.directory", { ...page, name: "%_", email: "@EXAMPLE", kind: "individual", externalId: "user", createdAt: "2024-02-29" })).json().total).toBe(6);
  const rubles = consoleContracts["partner.rewards"].response.parse((await send("partner.rewards", {
    ...getPage, rewardType: "as", currency: "ru", status: "PROV", sort: "amount", programId,
  })).json());
  expect(rubles.rows.map(row => row.amountMinor)).toEqual([1000n, 200n]);
  expect((await send("partner.rewards", { ...getPage, participantId: "person-255", eventId: "evt-255" })).json())
    .toMatchObject({ total: 1, rows: [{ id: "award-255" }] });
  for (const direction of ["asc", "desc"]) {
    const dated = (await send("partner.rewards", { ...getPage, sort: "disbursedAt", direction })).json();
    expect(dated.rows.slice(0, 2)).toMatchObject([{ id: "award-001", disbursedAt: tied.toISOString() }, { id: "award-000", disbursedAt: null }]);
  }
  expect((await send("partner.rewards", { ...getPage, sort: "disbursedAt", page: "6" })).json().rows).toHaveLength(6);
  const breakdown = (await send("partner.breakdown", { programId })).json();
  expect(breakdown.recentEvents).toHaveLength(10);
  expect(breakdown.rewards).toEqual(expect.arrayContaining([
    expect.objectContaining({ currency: "RUB", count: 2, amountMinor: "1200" }),
    expect.objectContaining({ currency: "USD", status: "approved", count: 253, amountMinor: "50600" }),
    expect.objectContaining({ currency: "USD", status: "disbursed", count: 1, amountMinor: "200" }),
  ]));
  expect((await send("partner.event", { id: "other-event" })).statusCode).toBe(404);
  expect((await send("partner.reward", { id: "award-255" }, other.projectId)).statusCode).toBe(404);
  expect((await send("partner.customer", { id: other.referrerParticipantId })).statusCode).toBe(404);
  expect((await send("customers.directory", { ...page, pageSize: 101 })).statusCode).toBe(400);
  expect((await send("events.directory", { ...page, sort: "unknown" })).statusCode).toBe(400);
  expect((await send("rewards.directory", { ...getPage, page: "0" })).statusCode).toBe(400);
  expect((await send("partner.activity", page, projectId, "https://foreign.test")).statusCode).toBe(403);
});

it("Два масштаба: total, top and trend stay scoped without dropping zero referrers", async () => {
  const { db, send, projectId, programId, participantId, other } = await fixture("performance");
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
});

it("Последний день: 251 all-time referrals but only one on leap day, no timezone drift", async () => {
  const { db, send, projectId, programId, participantId } = await fixture("performance_dates");
  await db.insert(p.referral).values(Array.from({ length: 251 }, (_, i) => ({
    id: `row-${i}`, externalId: `buyer-${i}`, referrerId: participantId, projectId, programId,
    createdAt: i === 250 ? tied : new Date("2024-03-01T00:00:00Z"),
  })));
  const dates = { startDate: "2024-02-28", endDate: "2024-02-29" };
  expect((await send("partner.performance", { ...dates, programId })).json()).toMatchObject({ referrals: 251,
    series: [{ date: "2024-02-28", referrals: 0 }, { date: "2024-02-29", referrals: 1 }] });
  for (const bad of [{ startDate: dates.startDate }, { ...dates, days: "2" }, { ...dates, endDate: "2024-02-31" },
    { ...dates, startDate: "2024-03-01" }, { days: "366" }])
    expect((await send("partner.performance", bad)).statusCode).toBe(400);
});

it("Два кода: complete participant counts and vanity are independent of one code's activation", async () => {
  const { db, send, projectId, programId, participantId } = await fixture("directory_codes");
  const scope = { projectId, programId, participantId };
  await db.insert(p.code).values(["first", "second"].map(code => ({ ...scope, code, id: `id-${code}`, createdAt: tied })));
  await db.insert(p.link).values({ projectId, id: "link", codeId: "id-second", productSlug: "beta", slug: "friend", destination: "https://example.test/" });
  await db.insert(p.eventDefinition).values({ id: "signup", type: "signup", name: "Signup" });
  const all = Array.from({ length: 101 }, (_, n) => String(n));
  await db.insert(p.referral).values(all.map(id => ({ id, projectId, programId, referrerId: participantId, name: `Friend ${id}`, externalId: `third-${id}` })));
  await db.insert(p.event).values(all.map(id => ({ ...event, ...scope, id })));
  expect((await send("partner.setCodeActive", { codeId: "id-first", isActive: false })).statusCode).toBe(200);
  const result = (await send("partner.customer", { id: participantId })).json();
  expect([result.referralCount, result.eventsCount, result.recentReferrals.length]).toEqual([101, 101, 5]);
  expect(result.codes).toMatchObject([{ code: "first", isActive: false }, { code: "second", isActive: true }]);
  expect(result.links).toMatchObject([{ codeId: "id-second", productSlug: "beta", slug: "friend" }]);
});

it("Статус без повтора: frozen facts retain exact minor units and reject a manual rewrite or direct payout", async () => {
  const { db, send, other, userId } = await fixture("directory_frozen");
  const { projectId, programId, referrerParticipantId: participantId } = other;
  await publishFixture(db, projectId, programId, userId);
  await db.insert(p.code).values({ id: "winter", projectId, programId, participantId, code: "winter" });
  await portalSales(db, other, "winter");
  const id = "winter-usd";
  const detail = await send("partner.event", { id }, projectId);
  expect(detail.json()).toMatchObject({ schemaVersion: 2, orderId: "order-winter-usd", orderAmountMinor: "9007199254740991", currency: "USD" });
  expect(detail.body).not.toContain("referralSnapshot");
  expect((await send("partner.eventStatus", { id, status: "failed", reason: "Wrong mode" }, projectId)).statusCode).toBe(403);
  const target = { id: "winter-start-0" };
  const managed = await send("partner.reward", target, projectId);
  expect(managed.json()).toMatchObject({ status: "approved", payoutManaged: true, disbursedAt: null, legacyDelivery: false });
  expect(managed.body).not.toContain("private-recipient");
  expect((await send("partner.commissionDisburse", target, projectId)).statusCode).toBe(403);
});

it("Правило без подмены: converting a template then saving it again cannot stack a second coupon silently", async () => {
  const { send, programId, participantId } = await fixture("directory_conversion");
  const signupDiscount = { type: "discount", amount: 10, unit: "fixed", currency: "USD" };
  const configured = await send("partner.configure", { programId, revision: 1, signupDiscount });
  expect(configured.statusCode).toBe(200);
  const before = (await send("partner.get", { programId })).json();
  const rule = before.rules[0];
  expect(rule.origin).toBe("template");
  const changed = await send("partner.ruleUpdate", { id: rule.id, programId, revision: before.revision,
    config: { ...rule.config, reward: { ...signupDiscount, amount: 7 } } });
  expect(changed.statusCode).toBe(200);
  expect((await send("partner.configure", { programId, revision: changed.json().revision, signupDiscount })).statusCode).toBe(409);
  expect((await send("partner.get", { programId })).json().rules).toMatchObject([{ id: rule.id, origin: "custom" }]);
  const signup = await send("partner.eventCreate", { eventType: "signup", programId, participantId });
  const result = await send("partner.rewards", { ...getPage, eventId: signup.json().eventId });
  expect(result.json()).toMatchObject({ total: 1, rows: [{ ruleId: rule.id, amountMinor: "700" }] });
});

it("Правило без подмены · Статус без повтора · Решение или выплата: one issuance survives rule retirement and audited edits", async () => {
  const { db, send, projectId, programId, participantId, userId, workspaceId } = await fixture("directory_actions");
  const config = { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee" };
  const cash = { ...config, reward: { type: "cash", amount: 5, currency: "USD" } };
  const bonus = { programId, name: "Bonus", type: "welcome_bonus", config: cash, revision: 1 };
  const first = (await send("partner.ruleCreate", bonus)).json();
  const second = (await send("partner.ruleCreate", { ...bonus, revision: first.revision, name: "Coupon",
    config: { ...config, reward: { type: "discount", amount: 10, unit: "percent" } } })).json();
  expect((await send("partner.ruleUpdate", { programId, revision: first.revision, id: first.id, name: "Stale" })).statusCode).toBe(409);
  const target = { programId, revision: second.revision, id: first.id };
  expect((await send("partner.ruleUpdate", { ...target, actions: [] })).statusCode).toBe(400);
  const changed = (await send("partner.ruleUpdate", { ...target, name: "Cash" })).json();
  const ordered = (await send("partner.ruleReorder", { programId, revision: changed.revision,
    ruleOrders: [{ ruleId: first.id, priority: 2 }, { ruleId: second.id, priority: 1 }] })).json();
  const create = await send("partner.eventCreate", { eventType: "signup", programId, participantId,
    metadata: { schemaVersion: 1, source: "api", customData: { note: "NOT_VISIBLE" } } });
  expect(create.statusCode).toBe(200);
  const id = create.json().eventId;
  const read = async () => (await send("partner.event", { id })).json();
  const initial = await read();
  expect(initial).toMatchObject({ transport: "web", outcome: "processed" });
  expect(JSON.stringify(initial)).not.toContain("NOT_VISIBLE");
  const awards = await db.select().from(p.commission).where(eq(p.commission.eventId, id));
  expect(awards.filter(row => row.type === "cash").map(row => row.amountMinor)).toEqual([500n]);
  const coupon = awards.find(row => row.type === "discount")!;
  expect(coupon.metadata).toMatchObject({ couponCode: expect.stringMatching(/^REF-[A-Z0-9]{6}$/), minPurchaseAmount: 50,
    validUntil: new Date(Date.parse(initial.occurredAt) + 30 * 86_400_000).toISOString() });
  const api = await Effect.runPromise(acceptClassic({ id: "classic-control", issuedBy: userId,
    grant: { projectId, workspaceId, environment: "live", actions: ["classic"], programId: null } },
    "partner", "signup", { productId: projectId, programId, timestamp: tied.toISOString(), payload: { userId: "api-control" } })
    .pipe(Effect.provideService(Database, db)));
  const apiAwards = await db.select().from(p.commission).where(eq(p.commission.eventId, api.eventId));
  const apiCoupon = apiAwards.find(row => row.type === "discount")!;
  expect(apiCoupon.amountMinor).toBe(0n);
  expect(apiCoupon.metadata).not.toHaveProperty("couponCode");
  expect(apiCoupon.metadata).not.toHaveProperty("validUntil");
  const off = (await send("partner.ruleToggle", { programId, revision: ordered.revision, id: first.id })).json();
  expect(off.isActive).toBe(false);
  expect((await send("partner.ruleRemove", { programId, revision: off.revision, id: second.id })).json().isActive).toBe(false);
  for (const status of ["failed", "pending", "processed"]) {
    expect((await send("partner.eventStatus", { id, status, reason: `Audit ${status}` })).statusCode).toBe(200);
  }
  const after = await read();
  expect(after.rewardIds).toEqual(initial.rewardIds);
  expect(after.rewardIds).toHaveLength(2);
  expect(after.outcome).toBe(initial.outcome);
  expect(after.history[0]).toMatchObject({ actorId: userId, reason: "Audit processed" });
  expect((await send("partner.reward", { id: coupon.id })).json()).toMatchObject({ ruleName: "Coupon", disbursedAt: null, payoutManaged: false });
  expect((await send("partner.commissionDisburse", { id: coupon.id })).json().status).toBe("disbursed");
  expect((await send("partner.commissionDisburse", { id: coupon.id })).statusCode).toBe(409);
  await db.update(schema.workspaceMember).set({ role: "member" }).where(eq(schema.workspaceMember.userId, userId));
  expect((await send("partner.eventStatus", { id, status: "failed", reason: "revoked" })).statusCode).toBe(403);
  expect((await send("partner.ruleCreate", bonus)).statusCode).toBe(403);
});
