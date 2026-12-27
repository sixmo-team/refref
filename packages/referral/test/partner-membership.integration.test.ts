import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { Database } from "@refref/coredb/effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createWorkspaceProject, migratedDatabase } from "../../coredb/test/tenant-world.js";
import { joinProgram, requireOwner, verifyOwnership } from "../src/partner/membership.js";
import { rekeyParticipant } from "../src/participants.js";
import { fingerprint } from "../src/service.js";
import { hold, lockWaiters } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
let db: DBType;
let sequence = 0;
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "membership"), { schema });
}, 60_000);
afterAll(async () => { await close?.(); });

async function fixture() {
  const key = `membership-${++sequence}`;
  const { workspaceId, projectId, programId } = await createWorkspaceProject(db.$client, key);
  const userId = `${key}-user`;
  const actorId = `${key}-admin`;
  const otherId = `${key}-other`;
  const termsId = `${key}-terms`;
  await db.insert(schema.user).values([userId, actorId, otherId].map((id) => ({
    id, name: id, email: `${id}@example.test`, emailVerified: true,
  })));
  await db.insert(schema.workspaceMember).values([
    { workspaceId, userId: actorId, role: "admin" },
    { workspaceId, userId: otherId, role: "member" },
  ]);
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "group" });
  const economics = { currency: "USD", calculationVersion: 1, basis: "paid" };
  const rule = {
    id: `${key}-reward`, type: "cash", priority: 1, origin: "template" as const,
    config: { amountMinor: 125 },
  };
  const snapshot = {
    projectId, programId, version: 1, mode: "frozen" as const, templateId: "single-sided",
    serverTracking: true, rewardConfig: { currency: "USD" }, startDate: null, endDate: null,
    economics, effectiveRules: [rule],
  };
  await db.insert(p.program).values({
    id: programId, projectId, templateId: snapshot.templateId, mode: snapshot.mode,
    status: "active", name: key, selfService: true, serverTracking: true,
    approvedBy: actorId, approvedAt: new Date(), approvedEconomics: economics,
    config: { selfService: { termsId }, rewardConfig: snapshot.rewardConfig },
  });
  await db.insert(p.rule).values({ ...rule, name: "Reward", projectId, programId, isActive: true });
  const terms = {
    id: termsId, projectId, programId, version: 1, mode: snapshot.mode,
    economics, effectiveRules: [rule], fingerprint: fingerprint(snapshot),
    body: "Reviewed terms. ".repeat(20), publishedBy: actorId,
    createdAt: new Date("2024-01-01T00:00:00Z"),
  };
  await db.insert(p.terms).values(terms);
  return { workspaceId, projectId, programId, userId, actorId, otherId, terms, rule };
}
type Fixture = {
  workspaceId: string;
  projectId: string;
  programId: string;
  userId: string;
  actorId: string;
  terms: { id: string };
};
const join = (f: Fixture, termsId = f.terms.id, userId = f.userId) =>
  db.transaction((tx) => joinProgram(tx, userId, f.programId, termsId));
const owner = (f: Fixture, userId = f.userId) =>
  db.transaction((tx) => requireOwner(tx, userId, f.projectId));
const rekey = (f: Fixture, externalId: string, newExternalId: string) =>
  Effect.runPromise(rekeyParticipant({ workspaceId: f.workspaceId, id: f.actorId, kind: "user" }, {
    projectId: f.projectId, participant: { kind: "individual", externalId }, newExternalId,
  }).pipe(Effect.provideService(Database, db)));
async function existing(f: Fixture, externalId = f.userId, kind: "individual" | "group" = "individual") {
  const participantId = `${f.projectId}-${kind}-${externalId}`;
  await db.insert(schema.participant).values({
    id: participantId, projectId: f.projectId, kind, externalId,
    provenance: { principal: "system:seed", operation: "historical" },
  });
  return { participantId, projectId: f.projectId, userId: f.userId, actorId: f.actorId, evidence: "case 123" };
}
const verify = (input: Parameters<typeof verifyOwnership>[1]) =>
  db.transaction((tx) => verifyOwnership(tx, input));

// Includes the transactional native webhook outbox, not only partner facts.
async function counts({ projectId }: Fixture) {
  const [row] = await db.execute(sql`SELECT
    (SELECT count(*)::int FROM public.participant WHERE project_id=${projectId}) AS people,
    (SELECT count(*)::int FROM public.webhook_event WHERE project_id=${projectId}) AS notifications,
    (SELECT count(*)::int FROM partner.owner WHERE project_id=${projectId}) AS owners,
    (SELECT count(*)::int FROM partner.code WHERE project_id=${projectId}) AS codes,
    (SELECT count(*)::int FROM partner.acceptance WHERE project_id=${projectId}) AS acceptances`);
  return row;
}
const empty = { people: 0, notifications: 0, owners: 0, codes: 0, acceptances: 0 };

it("legacyCodes: a chosen first code and acceptance succeed together, without silent substitution", async () => {
  const f = await fixture();
  const enroll = (userId: string, value: string) =>
    db.transaction(tx => joinProgram(tx, userId, f.programId, f.terms.id, value));
  for (const value of ["ab", "a".repeat(33), " ".repeat(62) + "aaa", "health", "Kaa", "fuck"]) {
    await expect(enroll(f.userId, value)).rejects.toMatchObject({ code: "invalid" });
    expect(await counts(f)).toEqual(empty);
  }
  const results = await Promise.allSettled([enroll(f.userId, " AnNa10 "), enroll(f.otherId, "ANNA10")]);
  expect(results.filter(result => result.status === "rejected")).toMatchObject([{ reason: { code: "conflict" } }]);
  const winner = results[0]!.status === "fulfilled" ? f.userId : f.otherId;
  const replay = await enroll(winner, "replacement");
  expect(results.filter(result => result.status === "fulfilled")).toEqual([{ status: "fulfilled", value: replay }]);
  expect(await db.select({ id: p.code.id, code: p.code.code }).from(p.code).where(eq(p.code.projectId, f.projectId)))
    .toEqual([{ id: replay.codeId, code: "anna10" }]);
  expect(await counts(f)).toEqual({ people: 1, notifications: 1, owners: 1, codes: 1, acceptances: 1 });
});
it("ownerCollision: concurrent self-joins converge; rekey and replay keep one owner and one code", async () => {
  const f = await fixture();
  await existing(f, f.userId, "group");
  const gate = hold(db, (tx) => tx.execute(sql`
    SELECT lock_participant_external_id(${f.projectId}, 'individual', ${f.userId})`));
  await gate.pid;
  const joined = Promise.all([join(f), join(f)]);
  try {
    await expect.poll(() => lockWaiters(db), { timeout: 3000 }).toBe(2);
  } finally {
    await gate.release();
  }
  const [a, b] = await joined;
  expect(b).toEqual(a);
  const [issued] = await db.select().from(p.code).where(eq(p.code.id, a.codeId));
  expect(issued?.code).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{7}$/);
  expect(await db.select().from(schema.participant).where(eq(schema.participant.id, a.participantId)))
    .toMatchObject([{ kind: "individual", externalId: f.userId, provenance: { principal: `user:${f.userId}` } }]);
  await rekey(f, f.userId, "renamed");
  expect(await owner(f)).toBe(a.participantId);
  expect(await join(f)).toEqual(a);
  expect(await counts(f)).toEqual({ people: 2, notifications: 1, owners: 1, codes: 1, acceptances: 1 });
});

it("never auto-claims a current or retired individual ID; only an independent project admin can attest", async () => {
  const f = await fixture();
  const proof = await existing(f);
  const foreign = await fixture();
  await expect(join(f)).rejects.toMatchObject({ code: "conflict" });
  await rekey(f, f.userId, "renamed");
  await expect(join(f)).rejects.toMatchObject({ code: "conflict" });
  await expect(owner(f)).rejects.toMatchObject({ code: "forbidden" });
  for (const actorId of [f.otherId, foreign.actorId])
    await expect(verify({ ...proof, actorId })).rejects.toMatchObject({ code: "forbidden" });
  await expect(verify({ ...proof, userId: f.actorId })).rejects.toMatchObject({ code: "forbidden" });
  await expect(verify({ ...proof, evidence: "   " })).rejects.toMatchObject({ code: "invalid" });
  await expect(verify({ ...proof, participantId: (await existing(foreign)).participantId }))
    .rejects.toMatchObject({ code: "not_found" });
  await expect(verify(await existing(f, "team", "group"))).rejects.toMatchObject({ code: "conflict" });
  expect(await counts(f)).toEqual({ ...empty, people: 2 });
  expect(await verify(proof)).toBe(proof.participantId);
  expect(await verify(proof)).toBe(proof.participantId);
  await expect(verify({ ...proof, evidence: "different" })).rejects.toMatchObject({ code: "conflict" });
  await expect(verify({ ...proof, userId: f.otherId })).rejects.toMatchObject({ code: "conflict" });
  expect(await counts(f)).toEqual({ ...empty, people: 2, owners: 1 });
  expect((await join(f)).participantId).toBe(proof.participantId);
});

it("rechecks occupancy after waiting for a native creator on R1", async () => {
  const f = await fixture();
  const gate = hold(db, (tx) => tx.insert(schema.participant).values({
    projectId: f.projectId, kind: "individual", externalId: f.userId,
    provenance: { principal: "system:seed", operation: "historical" },
  }));
  await gate.pid;
  const rejected = expect(join(f)).rejects.toMatchObject({ code: "conflict" });
  try {
    await expect.poll(() => lockWaiters(db), { timeout: 3000 }).toBe(1);
  } finally {
    await gate.release();
  }
  await rejected;
  expect(await counts(f)).toEqual({ ...empty, people: 1 });
});

it("does not grant access to an imported administrative binding without evidence", async () => {
  const f = await fixture();
  const { participantId } = await existing(f);
  await db.insert(p.owner).values({
    projectId: f.projectId, userId: f.userId, verifiedBy: f.actorId, participantId,
  });
  await expect(owner(f)).rejects.toMatchObject({ code: "forbidden" });
  await expect(join(f)).rejects.toMatchObject({ code: "forbidden" });
  expect(await counts(f)).toEqual({ ...empty, people: 1, owners: 1 });
});

it("a racing proof, self-join and rekey resolve to the attested participant without creating another", async () => {
  const f = await fixture();
  const proof = await existing(f, "customer");
  const gate = hold(db, (tx) => verifyOwnership(tx, proof));
  await gate.pid;
  const joined = join(f);
  const renamed = rekey(f, "customer", "renamed");
  try {
    await expect.poll(() => lockWaiters(db), { timeout: 3000 }).toBe(2);
  } finally {
    await gate.release();
  }
  expect((await renamed).participantId).toBe(proof.participantId);
  expect((await joined).participantId).toBe(proof.participantId);
  expect(await owner(f)).toBe(proof.participantId);
  expect(await counts(f)).toEqual({ people: 1, notifications: 0, owners: 1, codes: 1, acceptances: 1 });
});

it("rechecks the actual person for every read and join, including a ban with an elapsed date", async () => {
  const f = await fixture();
  await join(f);
  const before = await counts(f);
  await expect(owner(f, f.otherId)).rejects.toMatchObject({ code: "forbidden" });
  await expect(owner(await fixture(), f.userId)).rejects.toMatchObject({ code: "forbidden" });
  await db.insert(p.accountState).values({ userId: f.userId, banned: true, banExpires: new Date(0) });
  for (const state of ["banned", "service", "unverified"]) {
    if (state === "service")
      await db.update(p.accountState).set({ banned: false, service: true }).where(eq(p.accountState.userId, f.userId));
    if (state === "unverified") {
      await db.update(p.accountState).set({ service: false }).where(eq(p.accountState.userId, f.userId));
      await db.update(schema.user).set({ emailVerified: false }).where(eq(schema.user.id, f.userId));
    }
    await expect(owner(f)).rejects.toMatchObject({ code: "forbidden" });
    await expect(join(f)).rejects.toMatchObject({ code: "forbidden" });
  }
  expect(await counts(f)).toEqual(before);
});

it("re-reads publication after waiting; stale consent is not replayed and closed enrollment keeps the original code", async () => {
  const f = await fixture();
  const first = await join(f);
  const termsId = `${f.terms.id}-new`;
  const gate = hold(db, async (tx) => {
    await tx.update(p.program).set({
      revision: 2, selfService: false,
      config: { selfService: { termsId }, rewardConfig: { currency: "USD" } },
    }).where(eq(p.program.id, f.programId));
    await tx.insert(p.terms).values({ ...f.terms, id: termsId, body: "New terms. ".repeat(25), createdAt: new Date() });
  });
  await gate.pid;
  const stale = expect(join(f)).rejects.toMatchObject({ code: "conflict" });
  try {
    await expect.poll(() => lockWaiters(db), { timeout: 3000 }).toBe(1);
  } finally {
    await gate.release();
  }
  await stale;
  await expect(join(f, termsId, f.otherId)).rejects.toMatchObject({ code: "forbidden" });
  expect(await join(f, termsId)).toEqual(first);
  expect(await counts(f)).toEqual({ people: 1, notifications: 1, owners: 1, codes: 1, acceptances: 2 });
});

it.each(["rule", "economics", "date", "version", "fingerprint", "withdrawn", "paused", "snapshot", "rules", "pointer"] as const)(
  "rejects %s drift without leaving a participant, webhook, code or consent", async (change) => {
    const f = await fixture();
    if (change === "rule") {
      await db.update(p.rule).set({ config: { amountMinor: 250 } }).where(eq(p.rule.id, f.rule.id));
    } else if (change === "fingerprint" || change === "snapshot" || change === "rules" || change === "pointer") {
      const termsId = `${f.terms.id}-changed`;
      await db.insert(p.terms).values({
        ...f.terms, id: termsId, createdAt: new Date(),
        ...(change === "fingerprint" && { fingerprint: "stale" }),
        ...(change === "snapshot" && { economics: { ...f.terms.economics, currency: "EUR" } }),
        ...(change === "rules" && { effectiveRules: [] }),
      });
      if (change !== "pointer") {
        await db.update(p.program).set({ revision: 2,
          config: { selfService: { termsId }, rewardConfig: { currency: "USD" } },
        }).where(eq(p.program.id, f.programId));
      }
      await expect(join(f, change === "pointer" ? f.terms.id : termsId)).rejects.toMatchObject({ code: "conflict" });
      expect(await counts(f)).toEqual(empty);
      return;
    } else {
      const changes = {
        economics: { approvedEconomics: { ...f.terms.economics, currency: "EUR" } },
        date: { startDate: new Date(0) },
        version: { version: 2 },
        withdrawn: { approvedEconomics: null, approvedBy: null, approvedAt: null },
        paused: { status: "paused" },
      };
      await db.update(p.program).set({ revision: 2, ...changes[change] })
        .where(and(eq(p.program.projectId, f.projectId), eq(p.program.id, f.programId)));
    }
    await expect(join(f)).rejects.toMatchObject({ code: change === "paused" ? "forbidden" : "conflict" });
    expect(await counts(f)).toEqual(empty);
  },
);
