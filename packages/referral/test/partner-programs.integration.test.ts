import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { Effect } from "effect";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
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

it("a discount-only Double freezes an exact minimum, validity and empty commission; archived history keeps its slot", async () => {
  const who = actor();
  const projectId = world.p2.sandboxProjectId;
  const input = { projectId, templateId: "double-sided", name: "Double" };
  const { programId, revision } = await run(createPartnerProgram(who, input));
  const scope = { projectId, programId };
  const staged = await run(savePartnerProgram(who, { ...scope, revision, currency: "RUB", serverTracking: true,
    basis: null, discount: { valueType: "percentage", value: 12.345678, currency: "RUB", minPurchaseAmount: 12.34, validityDays: 5 } }));
  expect(staged.status).toBe("pending_approval");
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
