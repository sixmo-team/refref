import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import type { PartnerKey } from "@refref/types";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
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
