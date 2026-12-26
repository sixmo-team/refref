import { portalTermsSnapshot, type PortalOperation } from "@refref/api-contracts/apps/v1";
import { partnerOfferTerms } from "@refref/api-contracts/v1";
import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, createWorkspaceProject, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { partnerSettings, publishPartnerTerms, setPartnerSelfService } from "../src/partner/admission.js";
import { codeStats } from "../src/partner/code-stats.js";
import { joinProgram } from "../src/partner/membership.js";
import { portalOperation } from "../src/partner/portal.js";
import { rekeyParticipant } from "../src/participants.js";
import { historicalEdition } from "../src/transfer/history-mapping.js";
import { hold, waitingFor } from "./helpers.js";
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
