import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import type { PartnerKey } from "@refref/types";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { createPartnerProgram, rekeyParticipant, savePartnerProgram } from "../src/index.js";
import { finishClassic } from "../src/partner/commission.js";
import { acceptClassic, createPartnerEvent, updatePartnerEventStatus } from "../src/partner/events.js";
import type { ReferralError } from "../src/service.js";
import { hold, lockWaiters } from "./helpers.js";

let close: () => Promise<void>, world: TenantWorld, db: DBType, fresh: DBType;
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  const empty = await migratedDatabase(cluster, "classic_empty");
  await createTenantWorld(empty);
  fresh = drizzle(empty, { schema });
  const client = await migratedDatabase(cluster, "partner_classic");
  world = await createTenantWorld(client);
  db = drizzle(client, { schema });
  await db.insert(p.eventDefinition).values([
    { id: "legacy-purchase", type: "purchase", name: "Paid" },
    { id: "legacy-trial", type: "Trial", name: "Trial started" },
  ]);
  for (const project of [world.p1, world.p2]) await db.insert(p.projectPolicy).values({
    projectId: project.projectId, ingress: "partner", customerKind: "individual",
    customDefinitionIds: project === world.p2 ? ["legacy-trial"] : [],
  });
}, 60_000);
afterAll(async () => { await close?.(); });

const run = <A, E>(op: Effect.Effect<A, E, Database>, database = db) =>
  Effect.runPromise(op.pipe(Effect.provideService(Database, database)));
const result = (op: Effect.Effect<unknown, ReferralError, Database>) =>
  run(op.pipe(Effect.match({ onFailure: e => e.code, onSuccess: () => "success" })));
const actor = () => ({ id: world.users.ownerA.userId, kind: "user" as const, workspaceId: world.workspaceA });
const key = (projectId = world.p2.projectId): PartnerKey => ({ id: "classic-key", issuedBy: actor().id,
  grant: { projectId, workspaceId: world.workspaceA, environment: "live", programId: null, actions: ["classic"] } });
const timestamp = "2020-03-01T10:00:00Z";
const api = (programId: string, orderId: string, userId = world.p2.refereeExternalId, at = timestamp) =>
  acceptClassic(key(), "partner", "purchase", { productId: world.p2.projectId, programId, timestamp: at,
    payload: { userId, orderId, orderAmount: 200, currency: "unsupported", productIds: ["item"] } });
const web = (programId: string, orderId: string, orderAmount?: number) => ({
  projectId: world.p2.projectId, programId, participantId: world.p2.refereeParticipantId, eventType: "purchase",
  metadata: { schemaVersion: 1, source: "api", orderId, orderAmount },
});
const event = async (id: string) => (await db.select().from(p.event).where(eq(p.event.id, id)))[0]!;
const posted = (id: string) => db.select().from(p.commission).where(eq(p.commission.eventId, id)).orderBy(p.commission.ruleId);

function rule(id: string, reward: Record<string, unknown>, trigger = "purchase", participantType = "referee") {
  return { id, name: id, type: "legacy_bonus", origin: "custom" as const, priority: 1, isActive: true,
    config: { schemaVersion: 1, trigger: { event: trigger }, participantType, reward } };
}
async function program(programId: string, rules: Omit<typeof p.rule.$inferInsert, "projectId" | "programId">[]) {
  const projectId = world.p2.projectId;
  await db.insert(p.program).values({ id: programId, projectId, templateId: programId, name: programId,
    mode: "classic", status: "active" });
  await db.insert(p.rule).values(rules.map(row => ({ ...row, programId, projectId })));
  return { projectId, programId };
}
const percent = { type: "discount", unit: "percent", amount: 10, validityDays: 7, minPurchaseAmount: 75 };
const fixed = { type: "cash", unit: "fixed", amount: 10, currency: "EUR" };

it("firstDefinition: concurrent first API and web facts converge on one definition per standard type", async () => {
  const { p1, p2 } = world;
  for (const { projectId } of [p1, p2])
    await fresh.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  for (const eventType of ["signup", "purchase"] as const) {
    const purchase = eventType === "purchase";
    const gate = hold(fresh, tx => tx.execute(sql`LOCK TABLE partner.event_definition IN SHARE MODE`));
    await gate.pid;
    const apiFact = run(acceptClassic(key(p1.projectId), "partner", eventType, {
      productId: p1.projectId, timestamp, payload: { userId: "first", ...(purchase && { orderId: "first", orderAmount: 1 }) },
    }), fresh);
    const webFact = run(createPartnerEvent(actor(), { projectId: p2.projectId, eventType,
      participantId: p2.refereeParticipantId, ...(purchase && { metadata: { schemaVersion: 1, orderId: "first" } }),
    }), fresh);
    try { await expect.poll(() => lockWaiters(fresh)).toBe(2); } finally { await gate.release(); }
    const acks = await Promise.all([apiFact, webFact]);
    const facts = await fresh.select().from(p.event).where(inArray(p.event.id, acks.map(a => a.eventId)));
    const [definition] = await fresh.select().from(p.eventDefinition).where(eq(p.eventDefinition.type, eventType));
    expect(facts.map(r => [r.definitionId, r.outcome])).toEqual([[definition!.id, "processed"], [definition!.id, "processed"]]);
  }
}, 60_000);

it("firstDefinition: imported IDs and scoped custom triggers issue rewards; inadmissible manual facts never land", async () => {
  const scope = await program("custom", [rule("trial", fixed, "Trial")]);
  const who = actor();
  const { refereeParticipantId: participantId } = world.p2;
  const trial = { ...scope, participantId, eventType: "Trial" };
  const custom = await run(createPartnerEvent(who, trial));
  expect(await event(custom.eventId)).toMatchObject({ definitionId: "legacy-trial", outcome: "processed" });
  expect(await posted(custom.eventId)).toMatchObject([{ ruleId: "trial", amountMinor: 1000n, participantId }]);
  const purchase = await run(createPartnerEvent(who, web(scope.programId, "imported")));
  expect((await event(purchase.eventId)).definitionId).toBe("legacy-purchase");
  const before = await db.select({ id: p.event.id }).from(p.event).orderBy(p.event.id);
  expect(await result(createPartnerEvent(who, { projectId: world.p1.projectId, eventType: "Trial",
    participantId: world.p1.refereeParticipantId }))).toBe("forbidden");
  expect(await result(createPartnerEvent({ ...who, id: world.users.memberA.userId }, trial))).toBe("forbidden");
  await db.insert(p.referral).values({ ...scope, id: "mismatch", referrerId: world.p2.referrerParticipantId, externalId: "another" });
  for (const patch of [{ eventType: "trial" }, { eventType: "purchase" }, { participantId: world.p1.refereeParticipantId },
    { referralId: "mismatch" }, { metadata: { schemaVersion: 2, orderAmountMinor: 10 } }])
    expect(await result(createPartnerEvent(who, { ...trial, ...patch }))).not.toBe("success");
  expect(await db.select({ id: p.event.id }).from(p.event).orderBy(p.event.id)).toEqual(before);
});

it("classicEffects: transport, not metadata.source, determines percentage fallback and web coupons", async () => {
  const { projectId, programId } = await program("effects", [rule("signup-rate", percent, "signup"),
    rule("signup-cash", { ...percent, type: "cash" }, "signup"), rule("rate", percent),
    rule("flat-discount", { ...fixed, type: "discount" }), rule("cash", fixed)]);
  const signup = await run(acceptClassic(key(), "partner", "signup", {
    productId: projectId, programId, timestamp, payload: { userId: "new-buyer" },
  }));
  const rows = await posted(signup.eventId);
  expect(rows).toMatchObject([{ ruleId: "signup-cash", initialStatus: "pending_disbursal", amountMinor: 0n },
    { ruleId: "signup-rate", initialStatus: "approved", amountMinor: 0n }]);
  expect(rows[1]!.metadata).not.toHaveProperty("couponCode");
  for (const [id, amount, want] of [["missing", undefined, 1000n], ["zero", 0, 1000n], ["web200", 200, 2000n]] as const) {
    const { eventId } = await run(createPartnerEvent(actor(), web(programId, id, amount)));
    const stored = await event(eventId);
    const issued = await posted(eventId);
    expect(stored.transport).toBe("web");
    expect(issued).toMatchObject([
      { ruleId: "cash", amountMinor: 1000n, currency: "EUR", initialStatus: "pending_disbursal" },
      { ruleId: "flat-discount", amountMinor: 1000n, metadata: { couponCode: expect.stringMatching(/^REF-[A-Z0-9]{6}$/) } },
      { ruleId: "rate", amountMinor: want, initialStatus: "approved", metadata: { minPurchaseAmount: 50,
        couponCode: expect.stringMatching(/^REF-[A-Z0-9]{6}$/), validUntil: new Date(stored.occurredAt!.getTime() + 30 * 86_400_000).toISOString() } },
    ]);
    expect(issued[0]!.metadata).not.toHaveProperty("couponCode");
    expect(issued[1]!.metadata).not.toHaveProperty("minPurchaseAmount");
  }
  const paid = await run(api(programId, "api200"));
  const issued = await posted(paid.eventId);
  expect(issued).toMatchObject([{ ruleId: "cash", amountMinor: 1000n, currency: "EUR" },
    { ruleId: "flat-discount", amountMinor: 1000n }, { ruleId: "rate", amountMinor: 2000n }]);
  expect(issued[2]!.metadata).not.toHaveProperty("couponCode");
  expect(await result(api(programId, "web200"))).toMatch(/^(facts_)?conflict$/);
});

it("classicEffects: stack both recipients, signed ties and zero; skip only missing, inactive and first-only decisions", async () => {
  const first = rule("first-only", fixed);
  const scope = await program("recipients", [rule("sponsor", fixed, "purchase", "referrer"),
    rule("tie", { ...fixed, amount: -0.005, currency: "unsupported" }), rule("zero", { ...fixed, amount: 0 }),
    { ...rule("disabled", fixed), isActive: false }, { ...first, config: { ...first.config, conditions: { firstPaidOnly: true } } }]);
  const { refereeParticipantId: participantId, referrerParticipantId: referrerId, refereeExternalId: externalId } = world.p2;
  const unpaired = await run(api(scope.programId, "unpaired"));
  const buyerRows = [{ ruleId: "tie", participantId, amountMinor: -1n, currency: "USD" },
    { ruleId: "zero", participantId, amountMinor: 0n, currency: "EUR" }];
  expect(await posted(unpaired.eventId)).toMatchObject(buyerRows);
  await db.insert(p.referral).values({ ...scope, id: "paired", externalId, referrerId });
  const paired = await run(api(scope.programId, "paired"));
  expect(await posted(paired.eventId)).toMatchObject([{ ruleId: "sponsor", participantId: referrerId, amountMinor: 1000n }, ...buyerRows]);
});

it("receiptTime: late signup and a different input timestamp cannot reattribute an accepted order", async () => {
  const { projectId, programId } = await program("late", [rule("buyer", fixed)]);
  const userId = "late-buyer";
  const [clock] = await db.execute<{ at: number }>(sql`SELECT floor(extract(epoch FROM now()) * 1000)::float8 AS at`);
  const { eventId } = await run(api(programId, "earlier", userId));
  const before = await event(eventId);
  expect(before).toMatchObject({ participantId: null, referralId: null, outcome: "processed", ruleSnapshot: { inputTimestamp: timestamp },
    metadata: { orderAmount: 200, productIds: ["item"], customData: { userId, currency: "unsupported" } } });
  expect(before.occurredAt!.getTime()).toBeGreaterThanOrEqual(clock!.at);
  await run(acceptClassic(key(), "partner", "signup", { productId: projectId, programId, timestamp, payload: { userId } }));
  const replay = await run(api(programId, "earlier", userId, "2024-06-11T00:00:00Z"));
  expect(replay.eventId).toBe(eventId);
  expect(await event(eventId)).toEqual(before);
  expect(await posted(eventId)).toEqual([]);
  expect(await posted((await run(api(programId, "later", userId))).eventId)).toMatchObject([{ amountMinor: 1000n }]);
});

it.each([-100_000_000, 100_000_000])("classicOutcome: overflow at %i major rejects the entire accepted batch", async amount => {
  const { programId } = await program(`overflow-${amount}`, [rule(`a-${amount}`, fixed), rule(`b-${amount}`, { ...fixed, amount })]);
  const attempt = () => run(api(programId, programId));
  await expect(attempt()).rejects.toThrow();
  const [stored] = await db.select().from(p.event).where(eq(p.event.businessKey, programId));
  expect(stored).toMatchObject({ outcome: "failed" });
  await expect(attempt()).rejects.toThrow();
  expect(await posted(stored!.id)).toEqual([]);
  expect(await event(stored!.id)).toEqual(stored);
});

it("classicOutcome: interrupted posting rolls back, racing retries preserve the original coupon after edits, archive and status changes", async () => {
  const scope = await program("interrupt", [rule("saved-cash", fixed), rule("saved-coupon", percent)]);
  const body = web(scope.programId, "interrupted", 200);
  const attempt = () => run(createPartnerEvent(actor(), body));
  // Stop processing after the inserts and before either outcome can commit. Intake must be durable.
  await db.execute(sql`ALTER TABLE partner.event ADD CONSTRAINT interrupt_posting CHECK (business_key <> 'interrupted' OR outcome = 'pending')`);
  try { await expect(attempt()).rejects.toThrow(); }
  finally { await db.execute(sql`ALTER TABLE partner.event DROP CONSTRAINT interrupt_posting`); }
  const [saved] = await db.select().from(p.event).where(eq(p.event.businessKey, "interrupted"));
  expect(saved).toMatchObject({ outcome: "pending" });
  const id = saved!.id;
  expect(await posted(id)).toEqual([]);
  await db.update(p.rule).set({ isActive: false }).where(eq(p.rule.programId, scope.programId));
  await db.update(p.program).set({ revision: 2, status: "archived" }).where(eq(p.program.id, scope.programId));
  const gate = hold(db, tx => tx.select().from(p.event).where(eq(p.event.id, id)).for("update"));
  await gate.pid;
  const retries = Promise.all([attempt(), attempt()]);
  try { await expect.poll(() => lockWaiters(db)).toBe(2); } finally { await gate.release(); }
  const [a, b] = await retries;
  expect([a.eventId, b.eventId]).toEqual([id, id]);
  const issued = await posted(id);
  expect(issued).toMatchObject([{ ruleId: "saved-cash", amountMinor: 1000n }, { ruleId: "saved-coupon", amountMinor: 2000n }]);
  expect(saved!.ruleSnapshot).toMatchObject({ rules: [{ ruleId: "saved-cash" }, { ruleId: "saved-coupon", metadata: issued[1]!.metadata }] });
  for (const status of ["processed", "pending", "failed"]) {
    await run(updatePartnerEventStatus(actor(), { projectId: scope.projectId, id, status, reason: `review ${status}` }));
    expect(await event(id)).toMatchObject({ status, outcome: "processed" });
  }
  expect((await attempt()).eventId).toBe(id);
  expect(await posted(id)).toEqual(issued);
  expect(await event(id)).toMatchObject({ status: "failed", outcome: "processed" });
  const history = await db.select().from(p.eventStatusHistory).where(eq(p.eventStatusHistory.eventId, id)).orderBy(p.eventStatusHistory.revision);
  expect(history.map(r => [r.actorId, r.toStatus, r.reason])).toEqual(["processed", "pending", "failed"].map(s => [actor().id, s, `review ${s}`]));
});

it("classicOutcome: a rejected second insert can retry from failed; an extra commission blocks even a processed replay", async () => {
  const scope = await program("recovery", [rule("recover-a", fixed), rule("recover-b", fixed),
    { ...rule("recover-extra", fixed), isActive: false }]);
  const attempt = () => api(scope.programId, "retry-failed");
  await db.execute(sql`ALTER TABLE partner.commission ADD CONSTRAINT interrupt_batch CHECK (rule_id <> 'recover-b')`);
  try { expect(await result(attempt())).toBe("invalid"); }
  finally { await db.execute(sql`ALTER TABLE partner.commission DROP CONSTRAINT interrupt_batch`); }
  const [saved] = await db.select().from(p.event).where(eq(p.event.businessKey, "retry-failed"));
  expect(saved).toMatchObject({ outcome: "failed" });
  const eventId = saved!.id;
  expect(await posted(eventId)).toEqual([]);
  await db.update(p.rule).set({ isActive: false }).where(eq(p.rule.programId, scope.programId));
  expect((await run(attempt())).eventId).toBe(eventId);
  const issued = await posted(eventId);
  expect(issued).toMatchObject([{ ruleId: "recover-a", amountMinor: 1000n }, { ruleId: "recover-b", amountMinor: 1000n }]);
  await db.insert(p.commission).values({ ...issued[0]!, id: "extra-row", ruleId: "recover-extra" });
  expect(await result(attempt())).toBe("conflict");
  expect((await event(eventId)).outcome).toBe("processed");
});

it("classicOutcome: reject a mismatched saved proof or incomplete processed result without replacing accepted facts", async () => {
  const { projectId, programId } = await program("proof", [rule("proof-rule", fixed, "Trial")]);
  const { eventId } = await run(createPartnerEvent(actor(), { projectId, programId, eventType: "Trial", participantId: world.p2.refereeParticipantId }));
  const original = await event(eventId);
  for (const outcome of ["pending", "processed"] as const) {
    const id = `unproven-${outcome}`;
    const ruleSnapshot = outcome === "processed" ? original.ruleSnapshot : { ...original.ruleSnapshot as object, transport: "api" };
    await db.insert(p.event).values({ ...original, id, ruleSnapshot, outcome });
    expect(await result(finishClassic(actor(), projectId, id))).toBe("conflict");
    expect((await event(id)).outcome).toBe(outcome === "processed" ? outcome : "failed");
    expect(await posted(id)).toEqual([]);
  }
});

it("concurrent signup retries share a public-code binding, not another buyer's referral or a payment", async () => {
  const { projectId, referrerParticipantId, refereeParticipantId } = world.p2;
  const { programId, revision } = await run(createPartnerProgram(actor(), {
    projectId, templateId: "single-sided", name: "Ordinary Single",
  }));
  const scope = { projectId, programId };
  const saved = await run(savePartnerProgram(actor(), { ...scope, revision,
    cash: { valueType: "fixed", value: 1.23, currency: "USD" } }));
  expect(saved.status).toBe("active");
  const userId = "shopper42", refcode = "reader42", codeId = "internal-reader";
  await db.insert(p.code).values([
    { ...scope, id: codeId, code: refcode, participantId: referrerParticipantId },
    { ...scope, id: "other-code", code: userId, participantId: refereeParticipantId },
  ]);
  await db.insert(p.referral).values({ ...scope, id: "decoy", referrerId: refereeParticipantId, externalId: refcode });
  const signup = (code: string, buyer = userId) => acceptClassic(key(), "partner", "signup", {
    productId: projectId, programId, timestamp, payload: { userId: buyer, refcode: code },
  });
  const before = await db.$count(schema.participant);
  expect(await result(signup("unknown42"))).toBe("forbidden");
  expect(await db.$count(schema.participant)).toBe(before);
  const links = () => db.select().from(p.referral).where(eq(p.referral.programId, programId)).orderBy(p.referral.externalId);
  expect(await links()).toMatchObject([{ id: "decoy" }]);

  const gate = hold(db, tx => tx.execute(sql`LOCK TABLE partner.referral IN SHARE MODE`));
  await gate.pid;
  const signups = Promise.all([run(signup(" READER42 ")), run(signup(refcode))]);
  try { await expect.poll(() => lockWaiters(db)).toBe(2); } finally { await gate.release(); }
  const [a, b] = await signups;
  expect(a.eventId).not.toBe(b.eventId);
  const first = await event(a.eventId);
  const attribution = { participantId: first.participantId, referralId: first.referralId, codeId, programId, outcome: "processed" };
  expect(first).toMatchObject({ ...attribution, participantId: expect.any(String), referralId: expect.any(String) });
  expect(await event(b.eventId)).toMatchObject(attribution);
  expect(await event((await run(signup(refcode))).eventId)).toMatchObject(attribution);
  const original = await links();
  expect(original).toMatchObject([{ id: "decoy" }, { id: first.referralId, externalId: userId,
    appliedCode: refcode, codeId, referrerId: referrerParticipantId }]);
  expect(await db.$count(p.commission, eq(p.commission.programId, programId))).toBe(0);
  const order = () => acceptClassic(key(), "partner", "purchase", { productId: projectId, programId, timestamp,
    payload: { userId, orderId: "ordinary", orderAmount: 100, currency: "USD" } });
  const paid = await run(order());
  expect(await event(paid.eventId)).toMatchObject(attribution);
  const rewards = await posted(paid.eventId);
  expect(rewards).toMatchObject([{ type: "cash", amountMinor: 123n, currency: "USD",
    initialStatus: "pending_disbursal", participantId: referrerParticipantId }]);
  expect(await run(order())).toEqual(paid);
  expect(await posted(paid.eventId)).toEqual(rewards);
  const anonymous = await run(api(programId, "no-buyer", "unknown-buyer"));
  expect(await event(anonymous.eventId)).toMatchObject({ participantId: null, referralId: null });
  expect(await posted(anonymous.eventId)).toEqual([]);
  expect(await links()).toEqual(original);
  const other = await event((await run(signup(refcode, "another-shopper"))).eventId);
  expect(other.referralId).not.toBe(first.referralId);
  expect(other.participantId).not.toBe(first.participantId);
  const alternate = await event((await run(signup(userId))).eventId);
  expect(alternate).toMatchObject({ participantId: first.participantId, codeId: "other-code" });
  expect(alternate.referralId).not.toBe(first.referralId);
  expect(await run(order())).toEqual(paid);
  expect(await posted(paid.eventId)).toEqual(rewards);
  expect(await result(api(programId, "ambiguous", userId))).toBe("conflict");
});

it.each([
  [100, 10, 1000n], [200, 5, 1000n], [1000, 2.5, 2500n], [500, 10, 5000n],
] as const)("classic cash: %i major at %s percent also earns the same fixed reward", async (orderAmount, amount, want) => {
  const id = `major-${orderAmount}`;
  const { projectId, programId } = await program(id, [
    rule(`${id}-flat`, { type: "cash", unit: "fixed", amount: 100 }),
    rule(`${id}-rate`, { type: "cash", unit: "percent", amount }),
  ]);
  const sale = () => run(acceptClassic(key(), "partner", "purchase", { productId: projectId, programId, timestamp,
    payload: { userId: world.p2.refereeExternalId, orderId: id, orderAmount, currency: "USD" } }));
  const ack = await sale();
  const issued = await posted(ack.eventId);
  expect(issued).toMatchObject([{ ruleId: `${id}-flat`, amountMinor: 10000n }, { ruleId: `${id}-rate`, amountMinor: want }]);
  expect(await sale()).toEqual(ack);
  expect(await posted(ack.eventId)).toEqual(issued);
});

it.each([
  ["missing", undefined, "not-a-currency", "USD"],
  ["invalid", "not-a-currency", "USD", "USD"],
  ["configured", "EUR", "not-a-currency", "EUR"],
] as const)("classic cash: %s rule currency takes precedence over payment metadata", async (tag, currency, paid, want) => {
  const id = `currency-${tag}`;
  const { projectId, programId } = await program(id, [rule(id, { ...fixed, amount: 1.25, currency })]);
  const ack = await run(acceptClassic(key(), "partner", "purchase", { productId: projectId, programId, timestamp,
    payload: { userId: world.p2.refereeExternalId, orderId: id, orderAmount: 25, currency: paid } }));
  expect(await posted(ack.eventId)).toMatchObject([{ amountMinor: 125n, currency: want, initialStatus: "pending_disbursal" }]);
});

it.each([
  ["api", "signup", 0n, 0n], ["web", "signup", -5000n, -2000n],
  ["api", "purchase", -1n, -1n], ["web", "purchase", -1n, -1n],
] as const)("signed %s %s: preserve each posting on reprocessing", async (transport, eventType, half, fifth) => {
  const id = `signed-${transport}-${eventType}`;
  const specs = [
    ["fixed", -1.25, -125n], ["fixed", -99_999_999.99, -9_999_999_999n], ["fixed", -0.005, -1n],
    ["fixed", -0.004, 0n], ["fixed", -1e-7, 0n], ["percent", -50, half], ["percent", -20, fifth],
  ] as const;
  const scope = await program(id, specs.map(([unit, amount], i) =>
    rule(`${id}-${i}`, { type: "cash", currency: "USD", unit, amount }, eventType)));
  const participantId = world.p2.refereeParticipantId;
  const order = eventType === "purchase" ? { orderId: id, orderAmount: 0.025 } : {};
  const { eventId } = transport === "api"
    ? await run(acceptClassic(key(), "partner", eventType, { productId: scope.projectId, programId: id, timestamp,
      payload: { userId: world.p2.refereeExternalId, ...order } }))
    : await run(createPartnerEvent(actor(), { ...scope, eventType, participantId, metadata: { schemaVersion: 1, ...order } }));
  const issued = await posted(eventId);
  expect(issued).toMatchObject(specs.map(([, , amountMinor], i) => ({ ruleId: `${id}-${i}`, participantId,
    amountMinor, currency: "USD", type: "cash", initialStatus: "pending_disbursal" })));
  await run(finishClassic(actor(), scope.projectId, eventId));
  expect(await event(eventId)).toMatchObject({ transport, outcome: "processed" });
  expect(await posted(eventId)).toEqual(issued);
});

it.each([
  ["api", "signup", undefined, 0n], ["api", "purchase", 200, 2000n],
  ["web", "signup", undefined, 1000n], ["web", "signup", 0, 1000n], ["web", "signup", 200, 2000n],
] as const)("classic %s %s at %s major: freeze percentage cash and discount independently", async (transport, eventType, base, want) => {
  const id = `coupons-${transport}-${base}`;
  const scope = await program(id, ["cash", "discount"].map(type =>
    rule(`${id}-${type}`, { ...percent, type, currency: "USD" }, eventType)));
  const participantId = world.p2.refereeParticipantId;
  const { eventId } = transport === "api"
    ? await run(acceptClassic(key(), "partner", eventType, { productId: scope.projectId, programId: id, timestamp,
      payload: { userId: world.p2.refereeExternalId, ...(eventType === "purchase" && { orderId: id, orderAmount: base }) } }))
    : await run(createPartnerEvent(actor(), { ...scope, eventType, participantId,
      metadata: { schemaVersion: 1, ...(base !== undefined && { orderAmount: base }) } }));
  const stored = await event(eventId);
  if (base === undefined) expect(stored.metadata).not.toHaveProperty("orderAmount");
  else expect(stored.metadata).toMatchObject({ orderAmount: base });
  const issued = await posted(eventId);
  expect(issued).toMatchObject([
    { type: "cash", amountMinor: want, currency: "USD", initialStatus: "pending_disbursal" },
    { type: "discount", amountMinor: want, currency: "USD", initialStatus: "approved" },
  ]);
  if (transport === "web") expect(issued[1]!.metadata).toMatchObject({
    couponCode: expect.stringMatching(/^REF-[A-Z0-9]{6}$/), minPurchaseAmount: 50,
    validUntil: new Date(stored.occurredAt!.getTime() + 30 * 86_400_000).toISOString(),
  });
  for (const row of issued) if (transport === "api" || row.type === "cash")
    for (const field of ["couponCode", "validUntil", "minPurchaseAmount"]) expect(row.metadata).not.toHaveProperty(field);
  await run(finishClassic(actor(), scope.projectId, eventId));
  expect(await posted(eventId)).toEqual(issued);
});

it("signup with no base keeps fixed cash, zero API percentages and distinct original web coupons", async () => {
  const scope = await program("no-base", [
    rule("flat-cash", { type: "cash", unit: "fixed", amount: 50 }, "signup"),
    rule("flat-coupon", { ...percent, unit: "fixed", amount: 25 }, "signup"),
    rule("rate-cash", { type: "cash", unit: "percent", amount: 15 }, "signup"),
    rule("rate-coupon", percent, "signup"),
  ]);
  const apiSignup = await run(acceptClassic(key(), "partner", "signup", { timestamp, productId: scope.projectId,
    programId: scope.programId, payload: { userId: world.p2.refereeExternalId } }));
  expect(await posted(apiSignup.eventId)).toMatchObject([{ amountMinor: 5000n }, { amountMinor: 2500n },
    { amountMinor: 0n }, { amountMinor: 0n }]);
  const { eventId } = await run(createPartnerEvent(actor(), { ...scope, eventType: "signup", participantId: world.p2.refereeParticipantId }));
  const issued = await posted(eventId);
  const { occurredAt } = await event(eventId);
  const coupon = { currency: "USD", type: "discount", initialStatus: "approved",
    metadata: { validUntil: new Date(occurredAt!.getTime() + 30 * 86_400_000).toISOString(), couponCode: expect.stringMatching(/^REF-[A-Z0-9]{6}$/) } };
  expect(issued).toMatchObject([{ amountMinor: 5000n }, { ...coupon, amountMinor: 2500n },
    { amountMinor: 1500n }, { ...coupon, amountMinor: 1000n }]);
  expect(issued[1]!.metadata).not.toHaveProperty("minPurchaseAmount");
  expect(issued[3]!.metadata).toMatchObject({ minPurchaseAmount: 50 });
  const metadata = issued[1]!.metadata;
  if (!metadata || typeof metadata !== "object" || !("couponCode" in metadata)) throw new Error("Missing fixed coupon");
  expect(issued[3]!.metadata).not.toMatchObject({ couponCode: metadata.couponCode });
  await run(finishClassic(actor(), scope.projectId, eventId));
  expect(await posted(eventId)).toEqual(issued);
});

it.each([
  ["api", 100_000_000], ["api", -100_000_000], ["web", 100_000_000], ["web", -100_000_000],
] as const)("durably fails %s signup at %i major without posting a partial batch", async (transport, amount) => {
  const id = `overflow-signup-${transport}-${amount}`;
  const scope = await program(id, [rule(`${id}-a`, fixed, "signup"), rule(`${id}-b`, { ...fixed, amount, currency: "USD" }, "signup")]);
  const attempt = transport === "api"
    ? run(acceptClassic(key(), "partner", "signup", { productId: scope.projectId, programId: id, timestamp,
      payload: { userId: world.p2.refereeExternalId } }))
    : run(createPartnerEvent(actor(), { ...scope, participantId: world.p2.refereeParticipantId, eventType: "signup" }));
  await expect(attempt).rejects.toThrow();
  const rows = await db.select().from(p.event).where(eq(p.event.programId, id));
  expect(rows).toMatchObject([{ outcome: "failed", transport }]);
  expect(await posted(rows[0]!.id)).toEqual([]);
});

it("replays optional and signed-zero manual metadata as JSON without reissuing a coupon", async () => {
  const { programId } = await program("manual-json", [rule("manual-coupon", percent)]);
  const body = web(programId, "manual-json-order");
  const input = { ...body, metadata: { ...body.metadata, customData: { total: -0 } } };
  const send = (payload: unknown) => run(createPartnerEvent(actor(), payload));
  const first = await send(input);
  const rows = await posted(first.eventId);
  expect(rows).toMatchObject([{ amountMinor: 1000n, metadata: { couponCode: expect.stringMatching(/^REF-/) } }]);
  expect(await send(input)).toEqual(first);
  expect(await send(JSON.parse(JSON.stringify(input)))).toEqual(first);
  expect(await posted(first.eventId)).toEqual(rows);
  expect(await result(createPartnerEvent(actor(), { ...body, metadata: { ...input.metadata, orderAmount: 0 } })))
    .toBe("facts_conflict");
});

it("keeps a single signup binding across a buyer rekey and either classic profile", async () => {
  const scope = await program("alias-signup", [rule("alias-cash", fixed, "purchase", "referrer")]);
  const refcode = "readerrekey";
  await db.insert(p.code).values({ ...scope, id: "alias-code", code: refcode, participantId: world.p2.referrerParticipantId });
  const signup = (profile: "partner" | "direct", userId: string) => run(acceptClassic(key(), profile, "signup", {
    productId: scope.projectId, timestamp, payload: { userId, refcode },
  }));
  const first = await event((await signup("direct", "buyer-old")).eventId);
  expect(first).toMatchObject({ programId: null, referralId: expect.any(String) });
  await run(rekeyParticipant(actor(), { projectId: scope.projectId,
    participant: { kind: "individual", externalId: "buyer-old" }, newExternalId: "buyer-new" }));
  const again = await event((await signup("partner", "buyer-new")).eventId);
  expect(again.id).not.toBe(first.id);
  expect(again).toMatchObject({ programId: scope.programId, participantId: first.participantId, referralId: first.referralId });
  expect(await db.$count(p.referral, eq(p.referral.programId, scope.programId))).toBe(1);
  const paid = await run(api(scope.programId, "alias-order", "buyer-new"));
  expect(await event(paid.eventId)).toMatchObject({ referralId: first.referralId });
  expect(await posted(paid.eventId)).toMatchObject([{ participantId: world.p2.referrerParticipantId, amountMinor: 1000n }]);
});
