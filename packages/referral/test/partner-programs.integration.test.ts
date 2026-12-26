import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { Effect } from "effect";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, createWorkspaceProject, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { archivePartnerProgram, createPartnerProgram, getPartnerProgram, reviewEconomics, savePartnerProgram,
  updatePartnerProgram } from "../src/index.js";
import { approvedEconomics } from "../src/partner/program-policy.js";
import { createApprovedFixture } from "./partner-program-fixture.js";

let cluster: Awaited<ReturnType<typeof startPostgres>>, world: TenantWorld, db: DBType;
beforeAll(async () => {
  cluster = await startPostgres();
  const sql = await migratedDatabase(cluster, "economic_review");
  world = await createTenantWorld(sql);
  db = drizzle(sql, { schema });
  for (const { sandboxProjectId } of [world.p1, world.p2])
    await db.insert(p.projectPolicy).values({ projectId: sandboxProjectId, ingress: "partner", customerKind: "individual" });
}, 60_000);
afterAll(async () => { await cluster?.close(); });
const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
const actor = () => ({ id: world.users.ownerA.userId, kind: "user" as const, workspaceId: world.workspaceA });
const outcome = <A, E extends { code: string }>(op: Effect.Effect<A, E, Database>) =>
  run(op.pipe(Effect.match({ onFailure: error => error.code, onSuccess: () => "success" })));

it("changeEconomicTerms: neither design nor a retry changes the approval, but a new rate suspends resolve", async () => {
  const who = actor();
  const projectId = world.p1.sandboxProjectId;
  const programId = await createApprovedFixture(db, who.workspaceId, projectId, who.id, true);
  const scope = { projectId, programId };
  const current = () => run(getPartnerProgram(who, scope));
  const approved = () => db.transaction(tx => approvedEconomics(tx, projectId, programId));
  const history = () => db.select().from(p.programReview).where(eq(p.programReview.programId, programId));
  const before = await history();
  expect(before).toMatchObject([{ approvedBy: who.id }]);
  const initial = await current();
  const renamed = await run(updatePartnerProgram(who, { ...scope, revision: initial.revision, name: "Renamed",
    brandConfig: { landingPageUrl: world.p1.landingPageUrl, primaryColor: "#2244cc" } }));
  const save = (revision: number, value: number) => run(savePartnerProgram(who, { ...scope, revision,
    cash: { valueType: "percentage", value, currency: "USD" }, serverTracking: true, firstPaidOnly: true,
    currency: "USD", basis: "payable_amount" }));
  const unchanged = await save(renamed.revision, 10);
  expect(unchanged.status).toBe("active");
  expect((await current()).rules.map(r => r.id)).toEqual(initial.rules.map(r => r.id));
  expect((await approved()).commission.rules[0]?.config.reward.amount).toBe(10);
  const changed = await save(unchanged.revision, 2.123456);
  expect(changed.status).toBe("pending_approval");
  await expect(approved()).rejects.toMatchObject({ code: "conflict" });
  const draft = await current();
  expect(draft.brandConfig?.landingPageUrl).toBe(world.p1.landingPageUrl);
  const confirmation = { ...scope, revision: draft.revision, version: draft.version, termsFingerprint: draft.termsFingerprint,
    reviewFingerprint: draft.reviewFingerprint, reviewedPeriod: draft.period, currency: "USD", basis: "payable_amount",
    calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true };
  for (const patch of [{ reviewFingerprint: initial.reviewFingerprint }, { termsFingerprint: initial.termsFingerprint },
    { version: initial.version }, { revision: initial.revision }, { currency: "GBP" }, { basis: "base_amount" },
    { reviewedPeriod: { ...draft.period, startDate: "2026-02-01T00:00:00.000Z" } }])
    expect(await outcome(reviewEconomics(who, { ...confirmation, ...patch }))).toBe("conflict");
  for (const patch of [{ calculationVersion: 2 }, { ownershipPolicyVerified: false }, { edgeExamplesApproved: false }])
    expect(await outcome(reviewEconomics(who, { ...confirmation, ...patch }))).toBe("invalid");
  expect(await history()).toEqual(before);
  await run(reviewEconomics(who, confirmation));
  const rows = await history();
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(before[0]);
  expect((await approved()).commission.rules[0]?.config.reward.amount).toBe(2.123456);
  // An out-of-band edit cannot turn a changed active row into reviewed economics.
  const active = draft.rules.find(rule => rule.isActive)!;
  await db.update(p.rule).set({ priority: 17 }).where(eq(p.rule.id, active.id));
  await expect(approved()).rejects.toMatchObject({ code: "conflict" });
  await expect(db.delete(p.programReview).where(eq(p.programReview.programId, programId))).rejects.toThrow();
  expect(await history()).toContainEqual(before[0]);
});

it("an imported Single cannot lose its tracking or first-payment guard in a classic save", async () => {
  const who = actor();
  for (const [projectId, config] of [
    [world.p1.projectId, { serverTracking: { calculationVersion: 1 } }],
    [world.p2.projectId, { rewardConfig: { firstPaidOnly: true } }],
  ] as const) {
    await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
    const programId = `import-${projectId}`;
    await db.insert(p.program).values({ id: programId, projectId, config, mode: "classic", name: "Imported",
      status: "active", templateId: "single-sided" });
    const change = { projectId, programId, revision: 1, firstPaidOnly: false,
      cash: { valueType: "fixed", value: 10, currency: "USD" } };
    expect(await outcome(savePartnerProgram(who, change))).toBe("conflict");
    expect(await db.$count(p.rule, eq(p.rule.programId, programId))).toBe(0);
    expect(await run(savePartnerProgram(who, { ...change, serverTracking: true, basis: "payable_amount" })))
      .toMatchObject({ status: "pending_approval" });
  }
});

it.each(["classic", "conversion", "pending"])("never turns an imported Single signup coupon into a checkout discount (%s)", async stage => {
  const { workspaceId, projectId, programId } = await createWorkspaceProject(db.$client, `single-${stage}`);
  const who = { ...actor(), workspaceId };
  const scope = { projectId, programId };
  const pending = stage === "pending";
  const basis = "payable_amount";
  const referee = { type: "discount", valueType: "percentage", value: 20, currency: "USD", minPurchaseAmount: 50, validityDays: 30 };
  const referrer = { type: "cash", valueType: "fixed", value: 10, currency: "USD", ...(pending && { basis }) };
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: who.id, role: "admin" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ projectId, id: programId, name: "Imported Single", templateId: "single-sided",
    mode: "classic", status: pending ? "pending_approval" : "active", startDate: new Date("2024-01-01T00:00:00Z"),
    config: { rewardConfig: { referrer, referee } } });
  // B's signup "percentage" rule was executed as fixed, independently of the stored form value.
  const coupon = { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee",
    reward: { type: "discount", amount: 20, unit: "fixed", currency: "USD", minPurchaseAmount: 50, validityDays: 30 } };
  const signupId = `${programId}-signup`;
  await db.insert(p.rule).values([
    { ...scope, id: signupId, name: "Signup", type: "referee_signup_discount", origin: "template",
      isActive: !pending, priority: 90, config: coupon },
    { ...scope, id: `${programId}-cash`, name: "Cash", type: "referrer_purchase_reward", origin: "template",
      isActive: true, priority: 100, config: { schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer",
        reward: { type: "cash", amount: 10, unit: "fixed", currency: "USD" } } },
  ]);
  const current = () => run(getPartnerProgram(who, scope));
  let original = await current();
  const approve = (draft: typeof original) => reviewEconomics(who, { ...scope,
    revision: draft.revision, version: draft.version, termsFingerprint: draft.termsFingerprint,
    reviewFingerprint: draft.reviewFingerprint, reviewedPeriod: draft.period, currency: "USD", basis,
    calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true });
  if (pending) expect(await outcome(approve(original))).toBe("conflict");
  if (stage === "classic") {
    expect(original.rewardConfig).not.toHaveProperty("referee");
    await run(savePartnerProgram(who, { ...scope, revision: 1, cash: { valueType: "fixed", value: 11, currency: "USD" } }));
    original = await current();
    expect(original.rules.find(rule => rule.id === signupId)).toMatchObject({ isActive: true, config: coupon });
  }
  const conversion = { ...scope, revision: original.revision, serverTracking: true, basis };
  if (!pending) expect(await outcome(savePartnerProgram(who, conversion))).toBe("conflict");
  await run(savePartnerProgram(who, { ...conversion, excludedIds: pending ? [] : [signupId] }));
  const draft = await current();
  expect(draft.rewardConfig).not.toHaveProperty("referee");
  expect(draft.rules.find(rule => rule.id === signupId)).toMatchObject({ isActive: false, config: coupon });
  await run(approve(draft));
  expect(await db.transaction(tx => approvedEconomics(tx, projectId, programId))).toMatchObject({
    buyerDiscount: { kind: "none" }, validityDays: null, commission: { rules: [{ config: { reward: { type: "cash" } } }] },
  });
});

it("a discount-only Double freezes an exact minimum, validity and empty commission; archived history keeps its slot", async () => {
  const who = actor();
  const projectId = world.p2.sandboxProjectId;
  const input = { projectId, templateId: "double-sided", name: "Double" };
  const { programId, revision } = await run(createPartnerProgram(who, input));
  const scope = { projectId, programId };
  const staged = await run(savePartnerProgram(who, { ...scope, revision, currency: "RUB", serverTracking: true,
    basis: null, discount: { valueType: "percentage", value: 12.345678, currency: "RUB", minPurchaseAmount: 12.34, validityDays: 5 } }));
  expect(staged.status).toBe("pending_approval");
  expect(await run(savePartnerProgram(who, { ...scope, revision: staged.revision, serverTracking: true }))).toEqual(staged);
  const draft = await run(getPartnerProgram(who, scope));
  const reviewed = { ...scope, revision: draft.revision, version: draft.version, termsFingerprint: draft.termsFingerprint,
    reviewFingerprint: draft.reviewFingerprint, reviewedPeriod: draft.period, currency: "RUB", basis: null,
    calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true };
  expect(await outcome(reviewEconomics(who, reviewed))).toBe("invalid");
  const active = await run(reviewEconomics(who, { ...reviewed, startDate: "2024-01-01T00:00:00.000Z" }));
  expect(await db.transaction(tx => approvedEconomics(tx, projectId, programId))).toMatchObject({
    commission: { rules: [], basis: null }, validityDays: 5,
    buyerDiscount: { kind: "percent", percentDecimal: "12.345678", minPurchaseAmountMinor: 1234 },
  });
  const archived = await run(archivePartnerProgram(who, { ...scope, revision: active.revision }));
  expect(archived.status).toBe("archived");
  expect(await outcome(createPartnerProgram(who, input))).toBe("conflict");
  expect(await outcome(reviewEconomics(who, { ...reviewed, revision: archived.revision }))).toBe("conflict");
  expect((await db.select().from(p.programReview).where(eq(p.programReview.programId, programId)))[0]?.approvedBy).toBe(who.id);
});
