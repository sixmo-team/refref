import type { PortalOperation } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../coredb/test/tenant-world.js";
import { codeStats } from "../src/partner/code-stats.js";
import { joinProgram } from "../src/partner/membership.js";
import { portalOperation } from "../src/partner/portal.js";
import { rekeyParticipant } from "../src/participants.js";
import { hold, waitingFor } from "./helpers.js";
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
  expect(await run(user, "summary", { projectId })).toMatchObject({ programs: [{ programId,
    acceptances: [{ termsId: nextId, acceptedAt: expect.any(Date) }, { termsId, acceptedAt: expect.any(Date) }] }] });
  await db.update(p.program).set({ status: "paused", revision: 3 }).where(eq(p.program.id, programId));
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
    { currency: "RUB", paidPurchases: 1, paidAmountMinor: 1000n, approvedMinor: 70n, pendingMinor: 30n,
      rejectedMinor: 0n, disbursedMinor: 0n },
    { currency: "USD", paidPurchases: 2, paidAmountMinor: 9007199254740993n, approvedMinor: 0n, pendingMinor: 0n,
      rejectedMinor: 25n, disbursedMinor: 40n },
  ] }]);
  await expect(stats(from, new Date(to.getTime() + 1))).rejects.toMatchObject({ code: "invalid" });
  await expect(stats(to, from)).rejects.toMatchObject({ code: "invalid" });
  await expect(stats(new Date(NaN))).rejects.toMatchObject({ code: "invalid" });
  expect(await run(user, "codeStats", { projectId: world.p3.sandboxProjectId, from, to })).toBe("not_found");
});
