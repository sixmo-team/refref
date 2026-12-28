import { portalTermsSnapshot, type PortalOperation } from "@refref/api-contracts/apps/v1";
import { partnerOfferTerms } from "@refref/api-contracts/v1";
import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, createWorkspaceProject, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import type { PartnerKey } from "@refref/types";
import { createPartnerProgram, createPartnerRule, getPartnerProgram, partnerSettings, publishPartnerTerms, recordMinorPurchase,
  resolveReferralCode, reviewEconomics, savePartnerProgram, setPartnerSelfService } from "../src/index.js";
import { decideCommission } from "../src/partner/settlement.js";
import { codeStats } from "../src/partner/code-stats.js";
import { joinProgram } from "../src/partner/membership.js";
import { portalOperation } from "../src/partner/portal.js";
import { rekeyParticipant } from "../src/participants.js";
import { historicalEdition } from "../src/transfer/history-mapping.js";
import { hold, lockWaiters, waitingFor } from "./helpers.js";
import { offerFixture } from "./partner-offer-fixture.js";
import { from, portalSales, publishFixture, to } from "./partner-portal-fixture.js";

let close: (() => Promise<void>) | undefined;
let db: DBType;
let world: TenantWorld;
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_portal"), { schema });
  world = await createTenantWorld(db.$client);
});
afterAll(async () => { await close?.(); });

function run<K extends PortalOperation>(userId: string | null, key: K, input: unknown) {
  return Effect.runPromise(portalOperation(userId, key, input).pipe(
    Effect.provideService(Database, db),
    Effect.match({ onSuccess: value => value, onFailure: error => error.code }),
  ));
}

it.each([true, false])("shows the reviewed offer to the publisher, applicant and accepted owner (grant: %s)", async grant => {
  const f = await offerFixture(db, world, grant ? "access" : "discount", true, grant);
  const { productId: projectId, programId, termsId } = f.request;
  const actor = { workspaceId: f.key.grant.workspaceId, id: f.key.issuedBy, kind: "user" as const };
  const scope = { projectId, programId };
  const user = `${programId}-applicant`;
  await db.insert(schema.user).values({ id: user, name: user, email: `${user}@example.test`, emailVerified: true });
  const economics = { validFrom: null, validUntil: null, eligiblePlans: ["p1"], minMinor: null, combine: "exclude",
    usage: "oncePerTenantCode", firstPaidOnly: true, buyerOffer: !grant,
    accessGrant: grant ? { closedPlanRef: "closed", benefitTerm: "P1M" } : null,
    commission: grant ? null : expect.objectContaining({ basis: "payable_amount" }) };
  const settings = await Effect.runPromise(partnerSettings(actor, scope).pipe(Effect.provideService(Database, db)));
  expect(settings).toMatchObject({ current: true, termsId, economics });
  const rules = await run(null, "rules", { termsId });
  expect(rules).toMatchObject({ termsId, economics });
  expect(JSON.stringify(rules)).not.toMatch(/meteroidOfferCode|ee-benefit|approvedBy|disposable-approval/);
  expect(await run(user, "participation", { programId })).toMatchObject({ state: "join", rules });
  const input = { programId, termsId, code: grant ? "access10" : "discount10", acceptRules: true };
  expect(await run(user, "join", { ...input, acceptRules: false })).toBe("invalid");
  expect(await run(user, "join", input)).toMatchObject({ programId, code: input.code });
  await Effect.runPromise(setPartnerSelfService(actor, { ...scope, enabled: false }).pipe(Effect.provideService(Database, db)));
  const result = await Effect.runPromise(publishPartnerTerms(actor, { ...scope, expectedTermsId: termsId,
    body: "Updated offer terms. ".repeat(12), termsFingerprint: settings.fingerprint, confirmReviewedRules: true,
  }).pipe(Effect.provideService(Database, db)));
  expect(await run(actor.id, "rules", result)).toMatchObject({ economics, body: "Updated offer terms. ".repeat(12).trim() });
  expect(await run(null, "rules", { termsId })).toBe("not_found");
  expect(await run(user, "rules", { termsId })).toEqual(rules);
});

it("shows an accepter the original buyer-only terms without a reconstructed review or private extensions", async () => {
  const { projectId, programId } = await createWorkspaceProject(db.$client, "historical-double");
  const user = world.users.memberA.userId, publishedBy = world.users.ownerA.userId;
  const { termsId: currentId } = await publishFixture(db, projectId, programId, publishedBy, "double-sided");
  const { participantId } = await db.transaction(tx => joinProgram(tx, user, programId, currentId, "buyer10"));
  const commission = { basis: null, rules: [] };
  for (const [valueType, value, firstPaidOnly, expected] of [
    ["percentage", 7.123456, true, { kind: "percent", percentDecimal: "7.123456" }],
    ["fixed", 1.15, false, { kind: "fixed", amountMinor: 115 }],
  ] as const) {
    const termsId = `accepted-${valueType}`;
    const rewardConfig = { firstPaidOnly, evidence: "private-review", referee: {
      type: "discount", currency: "USD", valueType, value, minPurchaseAmount: 12.34, validityDays: 17, notes: "private-note",
    } };
    const startDate = "2023-01-01T00:00:00Z";
    const edition = historicalEdition({ fingerprint: "private-hash", startDate, endDate: null,
      rewardConfig: JSON.stringify(rewardConfig), commission: JSON.stringify(commission) }, commission);
    await db.insert(p.terms).values({ ...edition, projectId, programId, id: termsId, mode: "frozen", version: 1,
      publishedBy, body: "Original terms. ".repeat(20), startDate: new Date(startDate), createdAt: new Date(startDate) });
    expect(await run(user, "rules", { termsId })).toBe("not_found");
    await db.insert(p.acceptance).values({ id: `accept-${valueType}`, projectId, programId, termsId, participantId, userId: user });
    const rules = await run(user, "rules", { termsId });
    expect(rules).toMatchObject({ termsId, startDate: new Date(startDate), effectiveRules: [], economics: {
      commission, firstPaidOnly, currency: "USD", buyerDiscount: { ...expected, minPurchaseAmountMinor: 1234 }, validityDays: 17,
    } });
    expect(JSON.stringify(rules)).not.toMatch(/private-|rewardConfig|sourceEdition|publishedBy/);
    expect(await run(null, "rules", { termsId })).toBe("not_found");
  }
  expect(await run(user, "rules", { termsId: currentId })).toMatchObject({ economics: { currency: "RUB", validityDays: 30 } });
});

it("allows a commission-free buyer offer, but not a missing benefit, paid grant or conflicting grant", () => {
  const terms = { validFrom: null, validUntil: null, eligiblePlans: null, minMinor: "500", combine: "allow",
    usage: "oncePerTenantCode", firstPaidOnly: false, commission: null, accessGrant: null };
  const parse = (patch: object) => portalTermsSnapshot.safeParse({ economics: { ...terms, buyerOffer: true, ...patch }, effectiveRules: [] });
  expect(parse({}).data?.economics).toEqual({ ...terms, buyerOffer: true });
  const accessGrant = { closedPlanRef: "private", benefitTerm: "P3M" };
  for (const patch of [{ buyerOffer: false }, { accessGrant, minMinor: null }, { accessGrant, buyerOffer: false },
    { accessGrant, minMinor: null, buyerOffer: false, commission: { basis: null, rules: [] } }]) {
    expect(parse(patch).success).toBe(false);
  }
  expect(partnerOfferTerms.safeParse({ ...terms, accessGrant, meteroidOfferCode: "duplicate", minMinor: null }).success).toBe(false);
});

it("serializes a reviewed join with publication, keeps the first code and lets only the owner reaccept", async () => {
  const { projectId, programId } = world.p1;
  const { userId: user } = world.users.ownerB;
  const staff = world.users.memberA.userId;
  const { termsId, nextId, replace } = await publishFixture(db, projectId, programId, world.users.adminA.userId);
  const join = (id: string, code = " Blog10 ") => run(user, "join", { programId, termsId: id, code, acceptRules: true });
  expect(await run(user, "participation", { programId })).toMatchObject({
    state: "join", codes: [], suggestedCode: expect.stringMatching(/^[a-z0-9]{7}$/), rules: { termsId },
  });
  expect(await run(user, "memberships", {})).toEqual([]);
  const first = await join(termsId);
  expect(first).toMatchObject({ programId, code: "blog10", isActive: true });
  if (typeof first === "string") throw new Error("Join failed");
  const extra = (code: string) => run(user, "createCode", { programId, code });
  const summary = () => run(user, "summary", { projectId });
  expect(await summary()).toMatchObject({ programs: [{ programId, canActivateCodes: true }] });
  const [a, b] = await Promise.all([extra("Video10"), extra("video10")]);
  expect(a).toMatchObject({ code: "video10", isActive: true });
  expect(a).toEqual(b);
  const gate = hold(db, replace);
  const pid = await gate.pid;
  const stale = join(termsId);
  try {
    await expect.poll(() => waitingFor(db, pid)).toHaveLength(1);
  } finally { await gate.release(); }
  expect(await stale).toBe("conflict");
  expect(await summary()).toMatchObject({ programs: [{ programId, canActivateCodes: false }] });
  expect(await run(user, "participation", { programId })).toMatchObject({
    state: "join", codes: [first, a], suggestedCode: null, rules: { termsId: nextId },
  });
  expect(await run(staff, "participation", { programId })).toBe("forbidden");
  expect(await run(null, "rules", { termsId })).toBe("not_found");
  expect(await run(null, "rules", { termsId: nextId })).toBe("not_found");
  expect(await run(staff, "rules", { termsId })).toMatchObject({ termsId });
  expect(await run(user, "rules", { termsId: nextId })).toMatchObject({ termsId: nextId });
  expect(await extra("more10")).toBe("conflict");
  const toggle = (isActive: boolean) => run(user, "setCodeActive", { projectId, codeId: first.codeId, isActive });
  expect(await toggle(false)).toEqual({ ...first, isActive: false });
  expect(await toggle(true)).toBe("conflict");
  expect(await join(nextId, "another10")).toEqual({ ...first, isActive: false });
  expect(await extra("BLOG10")).toEqual({ ...first, isActive: false });
  expect(await toggle(true)).toEqual(first);
  expect(await extra("more10")).toMatchObject({ code: "more10" });
  expect(await summary()).toMatchObject({ programs: [{ programId, canActivateCodes: true,
    acceptances: [{ termsId: nextId, acceptedAt: expect.any(Date) }, { termsId, acceptedAt: expect.any(Date) }] }] });
  await db.update(p.program).set({ status: "paused", revision: 3 }).where(eq(p.program.id, programId));
  expect(await summary()).toMatchObject({ programs: [{ programId, canActivateCodes: false }] });
  expect(await run(user, "participation", { programId })).toMatchObject({ state: "joined" });
  expect(await toggle(false)).toEqual({ ...first, isActive: false });
  expect(await toggle(true)).toBe("forbidden");
  expect(await extra("late10")).toBe("forbidden");
});

it("rejects native collisions, assisted owners without proof, and stale economics without exposing hidden terms", async () => {
  const { projectId, programId, referrerParticipantId, refereeParticipantId } = world.p2;
  const user = world.users.adminA.userId;
  const { termsId } = await publishFixture(db, projectId, programId, world.users.ownerA.userId);
  await db.insert(schema.referralCode).values({ projectId, programId, participantId: refereeParticipantId, code: "Native10" });
  expect(await run(user, "codeAvailability", { programId, code: "native10" })).toEqual({ code: "native10", available: false });
  expect(await run(user, "join", { programId, termsId, code: "NATIVE10", acceptRules: true })).toBe("conflict");
  await db.insert(p.owner).values({ projectId, participantId: referrerParticipantId, userId: user, verifiedBy: world.users.ownerA.userId });
  expect(await run(user, "memberships", {})).toEqual([]);
  expect(await run(user, "summary", { projectId })).toBe("forbidden");
  await db.update(p.program).set({ startDate: new Date(0), revision: 2 }).where(eq(p.program.id, programId));
  expect(await run(null, "rules", { termsId })).toBe("not_found");
  expect(await run(world.users.memberA.userId, "participation", { programId })).toBe("conflict");
  expect(await run(null, "memberships", {})).toBe("forbidden");
});

it("counts a frozen payment once and keeps the owner across a rekey, not its namesake or another Project", async () => {
  const { projectId, programId, workspaceId } = world.p3;
  const user = world.users.ownerA.userId;
  const { termsId } = await publishFixture(db, projectId, programId, world.users.ownerB.userId);
  const { codeId } = await db.transaction(tx => joinProgram(tx, user, programId, termsId, "read10"));
  await portalSales(db, world.p3, codeId);
  await Effect.runPromise(rekeyParticipant({ workspaceId, kind: "user", id: world.users.ownerB.userId }, {
    projectId, participant: { kind: "individual", externalId: user }, newExternalId: "renamed",
  }).pipe(Effect.provideService(Database, db)));
  await db.insert(schema.participant).values({ projectId, kind: "group", externalId: user, id: "namesake",
    provenance: { principal: "system:seed", operation: "historical" } });
  await db.insert(p.code).values({ projectId, programId, id: "other-code", participantId: "namesake", code: "other10" });
  await portalSales(db, world.p3, "other-code");
  const stats = (start = from, end = to) => db.transaction(tx => codeStats(tx, user, projectId, start, end));
  expect(await stats()).toEqual([{ codeId, code: "read10", programId, programName: "Readers", isActive: true, metrics: [
    { mode: "frozen", currency: "RUB", paidPurchases: 1, paidAmountMinor: 1000n, adjustedPaidMinor: 0n, netPaidMinor: 1000n,
      adjustedMinor: 0n, netMinor: 100n, approvedMinor: 70n, pendingMinor: 30n, rejectedMinor: 0n, disbursedMinor: 0n },
    { mode: "frozen", currency: "USD", paidPurchases: 2, paidAmountMinor: 9007199254740993n, adjustedPaidMinor: 0n, netPaidMinor: 9007199254740993n,
      adjustedMinor: 0n, netMinor: 65n, approvedMinor: 0n, pendingMinor: 0n, rejectedMinor: 25n, disbursedMinor: 40n },
  ] }]);
  await expect(stats(from, new Date(to.getTime() + 1))).rejects.toMatchObject({ code: "invalid" });
  await expect(stats(to, from)).rejects.toMatchObject({ code: "invalid" });
  await expect(stats(new Date(NaN))).rejects.toMatchObject({ code: "invalid" });
  expect(await run(user, "codeStats", { projectId: world.p3.sandboxProjectId, from, to })).toBe("not_found");
});

it("binds a normalized personal code once, without granting workspace, payout or cross-owner access", async () => {
  const { projectId, programId, sandboxProjectId } = await createWorkspaceProject(db.$client, "chosen");
  const { termsId, nextId, replace } = await publishFixture(db, projectId, programId, world.users.ownerA.userId);
  const user = "chosen-user", rival = "chosen-rival", unverified = "new-user", newcomer = "newcomer";
  await db.insert(schema.user).values([user, rival, unverified, newcomer].map(id => ({
    id, name: id, email: `${id}@example.test`, emailVerified: id !== unverified,
  })));
  const input = { programId, termsId, code: "  ANNA10 ", acceptRules: true };
  const join = (id: string) => run(id, "join", input);
  const add = (id: string, code: string) => run(id, "createCode", { programId, code });
  expect(await join(unverified)).toBe("forbidden");
  expect(await run(user, "join", { ...input, acceptRules: false })).toBe("invalid");
  expect(await run(user, "join", { ...input, termsId: "obsolete" })).toBe("conflict");
  for (const code of ["ab", "A".repeat(33), "анна10", "anna-10", "Anna 10", "health", "Kaa"])
    expect(await run(user, "join", { ...input, code })).toBe("invalid");
  expect(await db.$count(p.acceptance, eq(p.acceptance.projectId, projectId))).toBe(0);
  expect(await db.$count(p.code, eq(p.code.projectId, projectId))).toBe(0);
  const [first, second] = await Promise.all([join(user), join(user)]);
  expect(first).toMatchObject({ programId, code: "anna10", isActive: true });
  expect(second).toEqual(first);
  if (typeof first === "string") throw new Error(first);
  expect(await join(rival)).toBe("conflict");
  expect(await db.$count(p.acceptance, eq(p.acceptance.projectId, projectId))).toBe(1);
  expect(await db.$count(schema.participant, eq(schema.participant.projectId, projectId))).toBe(1);
  const owners = await db.select().from(p.owner).where(eq(p.owner.projectId, projectId));
  expect(owners).toMatchObject([{ userId: user, verifiedBy: user, evidence: null }]);
  expect(await db.$count(schema.workspaceMember, eq(schema.workspaceMember.userId, user))).toBe(0);
  expect(await run(user, "summary", { projectId })).toMatchObject({ programs: [{ programId, codes: [first] }] });
  expect(await run(user, "wallet", { projectId, editRecipient: "true" })).toMatchObject({ recipient: null });
  expect(await run(rival, "summary", { projectId })).toBe("not_found");
  expect(await run(user, "summary", { projectId: sandboxProjectId })).toBe("not_found");

  const other = await run(rival, "join", { ...input, code: "rival10" });
  expect(other).toMatchObject({ code: "rival10", isActive: true });
  const short = await add(user, "a1b");
  expect(short).toMatchObject({ code: "a1b", isActive: true });
  if (typeof short === "string") throw new Error(short);
  expect(await add(user, "A1B")).toEqual(short);
  expect(await add(rival, "A1B")).toBe("conflict");
  expect(await add(user, "A".repeat(32))).toMatchObject({ code: "a".repeat(32), isActive: true });
  const disable = { projectId, codeId: short.codeId, isActive: false };
  expect(await run(rival, "setCodeActive", disable)).toBe("not_found");
  expect(await run(user, "setCodeActive", disable)).toEqual({ ...short, isActive: false });
  expect(await add(user, "a1b")).toEqual({ ...short, isActive: false });
  expect(await run(rival, "summary", { projectId })).toMatchObject({ programs: [{ codes: [other] }] });

  await db.transaction(replace);
  const updated = { ...input, termsId: nextId };
  expect(await run(newcomer, "join", { ...updated, code: "newjoin" })).toBe("forbidden");
  expect(await db.$count(p.owner, eq(p.owner.userId, newcomer))).toBe(0);
  expect(await db.$count(p.acceptance, eq(p.acceptance.userId, newcomer))).toBe(0);
  expect(await join(user)).toBe("conflict");
  expect(await add(user, "postjoin")).toBe("conflict");
  const gate = hold(db, tx => tx.select().from(p.program).where(eq(p.program.id, programId)).for("update"));
  const pid = await gate.pid;
  const consent = run(user, "join", { ...updated, code: "replacement" });
  let more;
  try {
    await expect.poll(() => waitingFor(db, pid)).toHaveLength(1);
    more = add(user, "postjoin");
    await expect.poll(() => lockWaiters(db)).toBe(2);
  } finally { await gate.release(); }
  expect(await consent).toEqual(first);
  expect(await more).toMatchObject({ code: "postjoin", isActive: true });
  expect(await db.$count(p.code, eq(p.code.participantId, owners[0]!.participantId))).toBe(4);
  expect(await db.select().from(p.code).where(eq(p.code.participantId, owners[0]!.participantId))).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.codeId, code: "anna10", isActive: true }),
    expect.objectContaining({ code: "postjoin", isActive: true }),
  ]));
});

it("settles an evidenced order after disable and ban and reports two currencies in adjacent half-open intervals", async () => {
  const { projectId, workspaceId } = await createWorkspaceProject(db.$client, "paid-code");
  const actor = { workspaceId, id: world.users.ownerA.userId, kind: "user" as const };
  const user = "paid-seller";
  await db.insert(schema.user).values({ id: user, name: user, email: `${user}@example.test`, emailVerified: true });
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: actor.id, role: "owner" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const op = <A, E>(e: Effect.Effect<A, E, Database>) => Effect.runPromise(e.pipe(Effect.provideService(Database, db)));

  async function purchase(currency: "RUB" | "USD", amount: number) {
    const late = currency === "RUB";
    const { programId, revision } = await op(createPartnerProgram(actor, { projectId, name: currency,
      templateId: late ? "single-sided" : "double-sided" }));
    const scope = { projectId, programId };
    const extra = late ? await op(createPartnerRule(actor, { ...scope, revision, name: "Order bonus", type: "bonus",
      priority: 2, isActive: true, config: { schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer",
        conditions: { firstPaidOnly: true }, reward: { type: "cash", amount: 0.5, unit: "fixed", currency } } })) : null;
    await op(savePartnerProgram(actor, { ...scope, revision: extra?.revision ?? revision, serverTracking: true,
      stackIds: extra ? [extra.id] : [], basis: "payable_amount", firstPaidOnly: true, currency,
      cash: { valueType: "fixed", value: 1, currency } }));
    const draft = await op(getPartnerProgram(actor, scope));
    const active = await op(reviewEconomics(actor, { ...scope, version: draft.version, revision: draft.revision,
      reviewedPeriod: draft.period, termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint,
      currency, basis: draft.basis, calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true }));
    async function publish(body: string) {
      const current = await op(partnerSettings(actor, scope));
      return op(publishPartnerTerms(actor, { ...scope, expectedTermsId: current.termsId, termsFingerprint: current.fingerprint,
        confirmReviewedRules: true, body: body.repeat(30) }));
    }
    const terms = await publish("Initial terms. ");
    await op(setPartnerSelfService(actor, { ...scope, enabled: true }));
    const input = { ...terms, programId, code: `${currency}10`, acceptRules: true };
    const joined = await run(user, "join", input);
    if (typeof joined === "string") throw new Error(joined);
    const key: PartnerKey = { id: "seller", issuedBy: actor.id,
      grant: { ...scope, workspaceId, environment: "live", actions: ["purchase", "resolve"] } };
    const userId = `buyer-${currency}`, orderId = `sale-${currency}`;
    const resolve = () => resolveReferralCode(key, { productId: projectId, programId, code: joined.code, customerExternalId: userId });
    if (late) {
      await op(setPartnerSelfService(actor, { ...scope, enabled: false }));
      const updated = await publish("Revised terms. ");
      expect(updated.termsId).not.toBe(terms.termsId);
      expect(await op(resolve().pipe(Effect.flip))).toMatchObject({ code: "conflict", message: "Current acceptance required." });
      expect(await run(user, "join", { ...input, ...updated })).toEqual(joined);
    }
    const { codeId, canonicalCode, referrerParticipantId, calculationVersion, firstPaidOnly, buyerDiscount, commission } = await op(resolve());
    expect(codeId).toBe(joined.codeId);
    const [clock] = await db.$client`SELECT clock_timestamp() AS now`;
    const at = new Date(clock!.now as Date);
    const timestamp = at.toISOString();
    const referralSnapshot = { schemaVersion: 1, calculationVersion, firstPaidOnly, acceptedAt: timestamp, offerVersion: "a".repeat(64),
      attribution: { productId: projectId, programId, codeId, codeValue: canonicalCode, referrerParticipantId }, buyerDiscount, commission,
      pricing: { currency, planCode: "base", priceVersion: "1", buyerDiscountReason: null, buyerDiscountApplicable: false,
        baseAmountMinor: amount, discountAmountMinor: 0, payableAmountMinor: amount } };
    const body = { productId: projectId, programId, timestamp, payload: { userId, orderId, currency, orderAmountMinor: amount,
      customer: { name: "Buyer", email: `${userId}@example.test` }, referralSnapshot } };
    if (late) {
      await db.insert(p.orderEvidence).values({ ...scope, orderId, externalId: userId, snapshot: referralSnapshot, version: active.version,
        evidence: "Sales register 105", closedAt: sql`clock_timestamp()` });
      expect(await run(user, "setCodeActive", { projectId, codeId, isActive: false })).toEqual({ ...joined, isActive: false });
      expect(await op(resolve().pipe(Effect.flip))).toMatchObject({ reason: "inactive" });
      await db.insert(p.accountState).values({ userId: user, banned: true });
    }
    const ack = await op(recordMinorPurchase(key, body));
    expect(ack.duplicate).toBe(false);
    expect(ack.rewards.map(r => r.amountMinor)).toEqual(late ? [100, 50] : [100]);
    expect(await op(recordMinorPurchase(key, body))).toEqual({ ...ack, duplicate: true });
    if (late) {
      await db.update(p.accountState).set({ banned: false }).where(eq(p.accountState.userId, user));
      await db.transaction(tx => decideCommission(tx, actor, { projectId, id: ack.rewards[0]!.id, status: "approved" }));
    }
    return { at, codeId };
  }
  const rub = await purchase("RUB", 1000), usd = await purchase("USD", 5000);
  const end = new Date(usd.at.getTime() + 1);
  const stats = (a: Date, b: Date) => db.transaction(tx => codeStats(tx, user, projectId, a, b));
  const cash = { paidPurchases: 1, rejectedMinor: 0n, disbursedMinor: 0n };
  const r = { codeId: rub.codeId, isActive: false, metrics: [
    { ...cash, currency: "RUB", paidAmountMinor: 1000n, pendingMinor: 50n, approvedMinor: 100n },
  ] };
  const u = { codeId: usd.codeId, isActive: true, metrics: [
    { ...cash, currency: "USD", paidAmountMinor: 5000n, pendingMinor: 100n, approvedMinor: 0n },
  ] };
  expect(await stats(rub.at, end)).toMatchObject([r, u]);
  expect(await stats(rub.at, usd.at)).toMatchObject([r, { ...u, metrics: [] }]);
  expect(await stats(usd.at, end)).toMatchObject([{ ...r, metrics: [] }, u]);
  expect(await stats(new Date(rub.at.getTime() - 1), rub.at)).toMatchObject([{ ...r, metrics: [] }, { ...u, metrics: [] }]);
});

it("does not tell an existing partner that stale published terms are current after enrollment closes", async () => {
  const { projectId, programId } = await createWorkspaceProject(db.$client, "stale-membership");
  const user = world.users.memberA.userId;
  const { termsId } = await publishFixture(db, projectId, programId, world.users.ownerA.userId);
  const { codeId } = await db.transaction(tx => joinProgram(tx, user, programId, termsId, "editions10"));
  await db.update(p.program).set({ selfService: false, startDate: new Date(0), revision: 2 }).where(eq(p.program.id, programId));
  expect(await run(user, "participation", { programId })).toBe("conflict");
  expect(await run(user, "rules", { termsId })).toMatchObject({ termsId, startDate: null });
  expect(await run(user, "setCodeActive", { projectId, codeId, isActive: false })).toMatchObject({ codeId, isActive: false });
});
