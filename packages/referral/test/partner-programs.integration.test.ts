import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { Effect } from "effect";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, createWorkspaceProject, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { archivePartnerProgram, createPartnerProgram, enrollPartnerReferrer, getPartnerProgram, resolveReferralCode,
  reviewEconomics, savePartnerProgram, updatePartnerProgram } from "../src/index.js";
import { approvedEconomics } from "../src/partner/program-policy.js";
import { createApprovedFixture } from "./partner-program-fixture.js";
import { hold, lockWaiters, waitingFor } from "./helpers.js";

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
    for (const value of [11, 12]) {
      await run(savePartnerProgram(who, { ...scope, revision: original.revision, cash: { valueType: "fixed", value, currency: "USD" } }));
      original = await current();
      expect(original.rewardConfig?.referrer?.value).toBe(value);
      expect(original.rules.filter(rule => rule.type === "referee_signup_discount")).toMatchObject([
        { id: signupId, isActive: true, config: coupon },
      ]);
    }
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

async function checkout(tag: string) {
  const { workspaceId, projectId } = await createWorkspaceProject(db.$client, tag);
  const who = { ...actor(), workspaceId };
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: who.id, role: "admin" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const shell = await run(createPartnerProgram(who, { projectId, templateId: "double-sided", name: "Double" }));
  const scope = { projectId, programId: shell.programId };
  const discount = { valueType: "percentage", value: 50, currency: "RUB" };
  const terms = { ...scope, firstPaidOnly: true, serverTracking: true, currency: "RUB", basis: "payable_amount",
    cash: { valueType: "fixed", value: 1, currency: "RUB" }, discount };
  const read = () => run(getPartnerProgram(who, scope));
  async function approve() {
    const draft = await read();
    return reviewEconomics(who, { ...scope, version: draft.version, revision: draft.revision,
      reviewedPeriod: draft.period, termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint,
      currency: "RUB", basis: draft.basis, calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true });
  }
  await run(savePartnerProgram(who, { ...terms, revision: shell.revision }));
  await run(await approve());
  const owner = await run(enrollPartnerReferrer(who, { ...scope, ownerUserId: world.users.memberA.userId,
    externalOwnershipVerified: true, evidence: "Verified contract" }));
  const resolve = () => resolveReferralCode({ id: "reader", issuedBy: who.id,
    grant: { ...scope, workspaceId, environment: "live", actions: ["resolve"] } },
  { productId: projectId, programId: scope.programId, code: owner.code, customerExternalId: "buyer" });
  return { who, scope, terms, read, resolve, approve };
}

it("checks exact buyer minima at both save and approval, never writing sales on resolve", async () => {
  const { who, scope, terms, read, resolve, approve } = await checkout("buyer-minima");
  const original = await read();
  const minimum = (minPurchaseAmount: number) => ({ ...terms.discount, minPurchaseAmount });
  for (const value of [1.001, 100000000]) {
    expect(await outcome(savePartnerProgram(who, { ...terms, revision: original.revision, discount: minimum(value) }))).toBe("invalid");
    expect(await read()).toEqual(original);
    expect((await run(resolve())).buyerDiscount).toEqual({ kind: "percent", percentDecimal: "50", minPurchaseAmountMinor: null });
  }
  for (const [value, minor] of [[1.01, 101], [99999999.99, 9999999999]] as const) {
    await run(savePartnerProgram(who, { ...terms, revision: (await read()).revision, discount: minimum(value) }));
    await run(await approve());
    expect(await run(resolve())).toMatchObject({
      buyerDiscount: { kind: "percent", percentDecimal: "50", minPurchaseAmountMinor: minor },
      commission: { basis: "payable_amount", rules: [{ config: { reward: { amount: 1, currency: "RUB" } } }] },
    });
  }
  for (const value of [1.001, 100000000]) {
    const current = await read();
    await db.update(p.program).set({ status: "pending_approval", revision: current.revision + 1, version: current.version + 1,
      serverTracking: false, approvedBy: null, approvedAt: null, approvedEconomics: null,
      config: { rewardConfig: { ...original.rewardConfig, referee: { type: "discount", ...minimum(value) } },
        serverProposal: { currency: "RUB", basis: "payable_amount" } } }).where(eq(p.program.id, scope.programId));
    const pending = await read();
    expect(pending).toMatchObject({ status: "pending_approval", serverTracking: false });
    expect(await outcome(await approve())).toBe("conflict");
    expect(await read()).toEqual(pending);
    expect(await run(resolve().pipe(Effect.flip))).toMatchObject({ reason: "inactive" });
  }
  expect(await db.$count(p.programReview, eq(p.programReview.programId, scope.programId))).toBe(3);
  expect(await db.$count(p.event, eq(p.event.projectId, scope.projectId))).toBe(0);
  expect(await db.$count(p.commission, eq(p.commission.projectId, scope.projectId))).toBe(0);
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, scope.projectId))).toBe(0);
});

it("a resolve queued behind a replacement sees inactive, then only the newly approved price and commission", async () => {
  const { who, scope, terms, read, resolve, approve } = await checkout("review-race");
  const initial = await run(resolve());
  expect(initial).toMatchObject({ buyerDiscount: { percentDecimal: "50" },
    commission: { basis: "payable_amount", rules: [{ config: { reward: { amount: 1, currency: "RUB" } } }] } });
  const widgetConfig = { position: "bottom-left", title: "My retained invitation", triggerText: "Share our club", icon: "heart",
    cssVariables: { "--primary": "#abcdef", "--radius": "17px" }, enabledPlatforms: {
      telegram: true, facebook: false, instagram: false, linkedin: false, twitter: false, email: true, whatsapp: false,
    } };
  const { revision } = await run(updatePartnerProgram(who, { ...scope, revision: (await read()).revision, widgetConfig }));
  const gate = hold(db, tx => tx.select().from(p.program).where(eq(p.program.id, scope.programId)).for("update"));
  const pid = await gate.pid;
  const writer = run(savePartnerProgram(who, { ...terms, revision, basis: "base_amount",
    cash: { ...terms.cash, value: 3 }, discount: { ...terms.discount, value: 25 } }));
  let pending;
  try {
    await expect.poll(() => waitingFor(db, pid)).toHaveLength(1);
    pending = run(resolve().pipe(Effect.flip));
    await expect.poll(() => lockWaiters(db)).toBe(2);
  } finally { await gate.release(); }
  expect((await writer).status).toBe("pending_approval");
  expect(await pending).toMatchObject({ reason: "inactive" });
  const retained = (await read()).widgetConfig;
  expect(retained).toMatchObject(widgetConfig);
  expect(Object.keys(retained!.enabledPlatforms)).toEqual(Object.keys(widgetConfig.enabledPlatforms));
  await run(await approve());
  const resolved = await run(resolve());
  expect(resolved).toMatchObject({ buyerDiscount: { percentDecimal: "25" },
    commission: { basis: "base_amount", rules: [{ config: { reward: { amount: 3, currency: "RUB" } } }] } });
  const prior = initial.commission.rules[0]!;
  expect(resolved.commission.rules[0]!.ruleId).not.toBe(prior.ruleId);
  expect((await read()).rules.find(row => row.id === prior.ruleId)).toMatchObject({ isActive: false, config: prior.config });
  expect(await db.$count(p.purchase, eq(p.purchase.projectId, scope.projectId))).toBe(0);
  expect(await db.$count(p.commission, eq(p.commission.projectId, scope.projectId))).toBe(0);
});

it("edits a B template from its reconciled fixed rule even when the old form was never stored", async () => {
  const { workspaceId, projectId, programId } = await createWorkspaceProject(db.$client, "legacy-fixed");
  const who = { ...actor(), workspaceId };
  const scope = { projectId, programId };
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: who.id, role: "admin" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: programId, projectId, name: "Imported Single", templateId: "single-sided",
    mode: "classic", status: "active", config: { schemaVersion: 1 } });
  const reward = { type: "cash", unit: "fixed", amount: 10, currency: "EUR" };
  await db.insert(p.rule).values({ ...scope, id: "b-template", name: "Cash", type: "referrer_purchase_reward",
    origin: "template", priority: 100, isActive: true, config: { schemaVersion: 1, trigger: { event: "purchase" },
      participantType: "referrer", reward } });
  const read = () => run(getPartnerProgram(who, scope));
  const old = await read();
  expect(old.rewardConfig?.referrer).toEqual({ type: "cash", currency: "EUR", value: 10, valueType: "fixed" });
  const saved = await run(savePartnerProgram(who, { ...scope, revision: old.revision, firstPaidOnly: false,
    serverTracking: true, basis: "base_amount", currency: "EUR" }));
  const pending = await read();
  expect(pending.rules).toMatchObject([{ id: "b-template", isActive: true, config: { reward } }]);
  const first = await run(savePartnerProgram(who, { ...scope, revision: saved.revision, firstPaidOnly: true,
    serverTracking: true, basis: "base_amount", currency: "EUR" }));
  const draft = await read();
  expect(draft.rules.filter(r => r.isActive)).toMatchObject([{ config: { reward, conditions: { firstPaidOnly: true } } }]);
  await run(reviewEconomics(who, { ...scope, version: first.version, revision: first.revision,
    termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint, reviewedPeriod: draft.period,
    currency: "EUR", basis: "base_amount", calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true }));
  expect((await db.transaction(tx => approvedEconomics(tx, projectId, programId))).commission.rules)
    .toMatchObject([{ config: { reward } }]);
});

it.each(["affiliate", "minimum", "validity", "zero", "signup"])(
  "does not grant a new approval for a pending imported %s", async kind => {
    const { workspaceId, projectId, programId } = await createWorkspaceProject(db.$client, `pending-${kind}`);
    const who = { ...actor(), workspaceId };
    const scope = { projectId, programId };
    const currency = "USD", basis = "payable_amount";
    await db.insert(schema.workspaceMember).values({ workspaceId, userId: who.id, role: "admin" });
    await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
    await db.insert(p.program).values({ id: programId, projectId, name: "Unreviewed",
      templateId: kind === "affiliate" ? "affiliate" : "single-sided", status: "pending_approval", mode: "classic",
      config: { rewardConfig: { referrer: { type: "cash", currency, basis, valueType: "fixed", value: 10 } } } });
    await db.insert(p.rule).values({ ...scope, id: `pending-rule-${kind}`, name: "Legacy", type: "cash", origin: "custom",
      priority: 1, isActive: true, config: { schemaVersion: 1, participantType: "referrer",
        trigger: { event: kind === "signup" ? "signup" : "purchase" },
        reward: { type: "cash", currency, amount: kind === "zero" ? 0 : 10, unit: "fixed",
          ...(kind === "minimum" && { minPurchaseAmount: 25 }), ...(kind === "validity" && { validityDays: 7 }) } } });
    const draft = await run(getPartnerProgram(who, scope));
    const review = { ...scope, version: draft.version, revision: draft.revision,
      termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint, reviewedPeriod: draft.period,
      currency, basis, calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true };
    expect(await outcome(reviewEconomics(who, review))).toBe("conflict");
    expect(await db.$count(p.programReview, eq(p.programReview.programId, programId))).toBe(0);
  },
);
