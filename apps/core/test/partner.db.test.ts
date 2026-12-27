import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { from, portalSales, publishFixture, to } from "../../../packages/referral/test/partner-portal-fixture.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test";
const root = "/apps/v1/partner";
const env = parseEnv({
  NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent", DISABLE_SIGN_UP: "false",
  CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
  DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false",
});
let close: (() => Promise<void>) | undefined;
let db: DBType;
let world: TenantWorld;
let app: FastifyInstance;
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_core"), { schema });
  world = await createTenantWorld(db.$client);
  app = await buildApp({ db, env, sendEmail: testEmailSender });
});
afterAll(async () => { try { await app?.close(); } finally { await close?.(); } });

async function login(name: string) {
  const payload = { email: `${name}@portal.test`, password: "synthetic-test-password", name,
    callbackURL: `${origin}/participant-portal/join/${world.p1.programId}` };
  const response = await signUpVerified(app, { headers: { origin }, payload });
  expect(response.statusCode).toBe(200);
  const { user: { id } } = response.json<{ user: { id: string } }>();
  const cookie = response.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  return { origin, cookie, "x-refref-user": id };
}

it("uses the session alone, never a full-access API key, active workspace, or supplied identity", async () => {
  const { programId, projectId, workspaceId } = world.p1;
  const { termsId, nextId, replace } = await publishFixture(db, projectId, programId, world.users.ownerA.userId);
  const a = await login("alice");
  const b = await login("bob");
  const staff = await login("merchant");
  await db.insert(schema.workspaceMember).values({ workspaceId, role: "owner", userId: staff["x-refref-user"] });
  const key = await app.inject({ method: "POST", url: "/api/auth/refref/api-keys", headers: staff,
    payload: { organizationId: workspaceId, name: "Backend", configId: "live", preset: "full_access" } });
  expect(key.statusCode).toBe(200);
  const keyOnly = { origin, "x-api-key": key.json<{ key: string }>().key, "x-refref-user": a["x-refref-user"] };
  const url = `${root}/programs/${programId}/join`;
  const payload = { termsId, acceptRules: true, code: "AnNa10" };
  const join = (headers: Record<string, string>, change = {}) =>
    app.inject({ method: "POST", url, headers, payload: { ...payload, ...change } });
  const rules = (id: string, headers = {}) => app.inject({ url: `${root}/rules/${id}`, headers });
  expect((await rules(termsId, { ...a, cookie: b.cookie })).statusCode).toBe(403);
  expect((await app.inject({ url: `${root}/memberships`, headers: { ...a, cookie: b.cookie } })).statusCode).toBe(403);
  const publicRules = await rules(termsId);
  expect(publicRules.statusCode).toBe(200);
  expect(publicRules.headers["cache-control"]).toBe("private, no-store");
  expect(publicRules.body).not.toMatch(/publishedBy|actorId|private-review|evidence|approvedBy/);
  expect(publicRules.json()).toMatchObject({ termsId, effectiveRules: [{ config: { amountMinor: 70 } }, { config: { amountMinor: 30 } }] });
  expect(publicRules.json().economics).toEqual({ calculationVersion: 1, currency: "RUB", basis: "payable_amount", validityDays: 30 });
  expect((await join(keyOnly)).statusCode).toBe(401);
  expect((await app.inject({ url: `${root}/memberships`, headers: keyOnly })).statusCode).toBe(401);
  expect((await join({ ...a, origin: "https://foreign.test" })).statusCode).toBe(403);
  expect((await join({ origin, cookie: a.cookie })).statusCode).toBe(403);
  expect((await join({ ...a, cookie: b.cookie })).statusCode).toBe(403);
  expect((await join(a, { userId: b["x-refref-user"] })).statusCode).toBe(400);
  expect((await join(a, { acceptRules: false })).statusCode).toBe(400);
  for (const code of ["health", "Kaa", "fuck", "ab", "A".repeat(33), " ".repeat(62) + "abc"])
    expect((await join(a, { code })).statusCode).toBe(400);
  const plain = await app.inject({ method: "POST", url, headers: { ...a, "content-type": "text/plain" }, payload: JSON.stringify(payload) });
  expect(plain.statusCode).toBe(415);
  expect(await db.select().from(p.owner).where(eq(p.owner.projectId, projectId))).toEqual([]);
  const results = await Promise.all([join(a), join(b)]);
  expect(results.map(r => r.statusCode).sort()).toEqual([200, 409]);
  const [winner, loser] = results[0].statusCode === 200 ? [a, b] as const : [b, a] as const;
  const first = results.find(r => r.statusCode === 200)!.json<{ codeId: string; code: string }>();
  expect(first.code).toBe("anna10");
  expect((await join(winner, { code: "replacement" })).json()).toEqual(first);
  expect(await db.select().from(p.owner).where(eq(p.owner.projectId, projectId))).toMatchObject([{ userId: winner["x-refref-user"] }]);
  expect(await db.select().from(p.code).where(eq(p.code.projectId, projectId))).toMatchObject([{ code: "anna10" }]);
  expect(await db.select().from(p.acceptance).where(eq(p.acceptance.projectId, projectId))).toMatchObject([{ termsId }]);
  expect(await db.select().from(schema.workspaceMember).where(eq(schema.workspaceMember.userId, winner["x-refref-user"]))).toEqual([]);
  expect((await app.inject({ url: `${root}/memberships`, headers: winner })).json()).toMatchObject([{ projectId }]);
  expect((await join(loser, { code: "other10" })).statusCode).toBe(200);
  const extra = (headers: typeof winner) => app.inject({ method: "POST", headers,
    url: `${root}/programs/${programId}/codes`, payload: { code: "Second10" } });
  const second = await Promise.all([extra(winner), extra(loser)]);
  expect(second.map(result => result.statusCode).sort()).toEqual([200, 409]);
  expect(second.find(result => result.statusCode === 200)!.json()).toMatchObject({ code: "second10" });
  const toggle = (headers: typeof winner, isActive: boolean) => app.inject({ method: "PATCH", headers,
    url: `${root}/projects/${projectId}/codes/${first.codeId}`, payload: { isActive } });
  expect((await toggle(loser, false)).statusCode).toBe(404);
  expect((await toggle(staff, false)).statusCode).toBe(404);
  expect(await db.select().from(p.code).where(eq(p.code.id, first.codeId))).toMatchObject([{ isActive: true }]);
  await db.transaction(replace);
  expect((await join(winner)).statusCode).toBe(409);
  expect((await toggle(winner, false)).statusCode).toBe(200);
  expect((await toggle(winner, true)).statusCode).toBe(409);
  expect((await rules(termsId)).statusCode).toBe(404);
  expect((await rules(termsId, keyOnly)).statusCode).toBe(403);
  expect((await rules(termsId, { "x-api-key": keyOnly["x-api-key"] })).statusCode).toBe(404);
  expect((await rules(termsId, staff)).statusCode).toBe(200);
  await db.delete(schema.workspaceMember).where(eq(schema.workspaceMember.userId, staff["x-refref-user"]));
  expect((await rules(termsId, staff)).statusCode).toBe(404);
  expect((await rules(termsId, winner)).statusCode).toBe(200);
  expect((await rules(nextId, winner)).statusCode).toBe(200);
  expect((await join(winner, { termsId: nextId })).json()).toMatchObject({ codeId: first.codeId, isActive: false });
  const userId = winner["x-refref-user"];
  await db.insert(p.accountState).values({ userId, banned: true, banExpires: new Date(0) });
  for (const state of ["banned", "service", "unverified"]) {
    if (state !== "banned") await db.update(p.accountState).set({ banned: false, service: state === "service" }).where(eq(p.accountState.userId, userId));
    if (state === "unverified") await db.update(schema.user).set({ emailVerified: false }).where(eq(schema.user.id, userId));
    const denied = await app.inject({ url: `${root}/projects/${projectId}/summary`, headers: winner });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers["cache-control"]).toBe("private, no-store");
    expect((await toggle(winner, true)).statusCode).toBe(403);
    expect((await rules(termsId, winner)).statusCode).toBe(404);
  }
});

it("Одна покупка — две комиссии: UTC, exact wire amounts, disabled and empty codes, no customer data", async () => {
  const { programId, projectId } = world.p2;
  const { termsId } = await publishFixture(db, projectId, programId, world.users.adminA.userId);
  const headers = await login("sales");
  const post = (path: string, payload: object) => app.inject({ method: "POST", url: `${root}/programs/${programId}/${path}`, headers, payload });
  const joined = await post("join", { termsId, code: "sales10", acceptRules: true });
  expect(joined.statusCode).toBe(200);
  const { codeId } = joined.json<{ codeId: string }>();
  await portalSales(db, world.p2, codeId);
  expect((await post("code-availability", { code: " SALES10 " })).json()).toEqual({ code: "sales10", available: false });
  expect((await post("codes", { code: "empty10" })).statusCode).toBe(200);
  expect((await app.inject({ method: "PATCH", headers, url: `${root}/projects/${projectId}/codes/${codeId}`,
    payload: { isActive: false } })).statusCode).toBe(200);
  const report = (project: string, end: Date) => app.inject({ headers,
    url: `${root}/projects/${project}/code-stats?from=${from.toISOString()}&to=${end.toISOString()}` });
  expect((await report(world.p1.projectId, to)).statusCode).toBe(404);
  expect((await report(projectId, new Date(to.getTime() + 1))).statusCode).toBe(400);
  expect((await report(projectId, from)).statusCode).toBe(400);
  for (const days of [30, 90, 365]) {
    const shorter = await report(projectId, new Date(from.getTime() + days * 86_400_000));
    expect(shorter.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ codeId, programId, programName: "Readers", isActive: false, metrics: [
        expect.objectContaining({ currency: "RUB", paidPurchases: 1, paidAmountMinor: "1000", netMinor: "100" }),
        expect.objectContaining({ currency: "USD", paidPurchases: 1, paidAmountMinor: "2", netMinor: "0" }),
      ] }),
      expect.objectContaining({ code: "empty10", metrics: [] }),
    ]));
  }
  const response = await report(projectId, to);
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("private, no-store");
  expect(response.body).not.toMatch(/buyer@example|customerExternalId|recipient|evidence|referee|participantId/i);
  expect(response.json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "empty10", metrics: [] }),
    expect.objectContaining({ codeId, isActive: false, metrics: [
      { mode: "frozen", currency: "RUB", paidPurchases: 1, paidAmountMinor: "1000", adjustedPaidMinor: "0", netPaidMinor: "1000",
        adjustedMinor: "0", netMinor: "100", approvedMinor: "70", pendingMinor: "30", rejectedMinor: "0", disbursedMinor: "0" },
      { mode: "frozen", currency: "USD", paidPurchases: 2, paidAmountMinor: "9007199254740993", adjustedPaidMinor: "0", netPaidMinor: "9007199254740993",
        adjustedMinor: "0", netMinor: "65", approvedMinor: "0", pendingMinor: "0", rejectedMinor: "25", disbursedMinor: "40" },
    ] }),
  ]));
});

it("keeps Sandbox private and uses independent user and public document IP limits", async () => {
  const { sandboxProjectId, programId } = world.p3;
  const { termsId } = await publishFixture(db, sandboxProjectId, programId, world.users.ownerB.userId);
  const headers = await login("limited");
  const url = `${root}/rules/${termsId}`;
  expect((await app.inject({ url })).statusCode).toBe(404);
  expect((await app.inject({ url: `${root}/programs/${programId}/participation`, headers })).statusCode).toBe(404);
  expect((await app.inject({ method: "POST", url: `${root}/programs/${programId}/join`, headers,
    payload: { termsId, code: "sandbox10", acceptRules: true } })).statusCode).toBe(404);
  const limited = await buildApp({ db, env, sendEmail: testEmailSender, requestLimit: { max: 1, windowMs: 60_000 } });
  try {
    const remoteAddress = "192.0.2.55";
    expect((await limited.inject({ url, remoteAddress })).statusCode).toBe(404);
    expect((await limited.inject({ url, remoteAddress })).statusCode).toBe(429);
    expect((await limited.inject({ url, remoteAddress: "192.0.2.56" })).statusCode).toBe(404);
    const other = await login("other");
    expect((await limited.inject({ url: `${root}/memberships`, headers: other, remoteAddress })).statusCode).toBe(200);
    const refused = await limited.inject({ url: `${root}/memberships`, headers: other });
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
  } finally { await limited.close(); }
});

it("publishes the accepted edition once across concurrent personal joins and rolls back a refused acceptance", async () => {
  const { projectId } = world.p3;
  const programId = "personal-live";
  const { termsId } = await publishFixture(db, projectId, programId, world.users.ownerB.userId);
  const headers = await login("independent");
  const userId = headers["x-refref-user"];
  const url = `${root}/programs/${programId}/participation`;
  expect((await app.inject({ url })).statusCode).toBe(401);
  expect((await app.inject({ url, headers: { ...headers, "x-refref-user": world.users.ownerB.userId } })).statusCode).toBe(403);
  expect((await app.inject({ url, headers })).json()).toMatchObject({
    projectId, programId, state: "join", codes: [], rules: {
      termsId, body: "Initial terms. ".repeat(20), version: 1,
      economics: { currency: "RUB", basis: "payable_amount" },
      effectiveRules: [{ config: { amountMinor: 70 } }, { config: { amountMinor: 30 } }],
    },
  });
  const join = () => app.inject({ method: "POST", url: `${root}/programs/${programId}/join`, headers,
    payload: { termsId, acceptRules: true, code: " Independent10 " } });
  const sql = db.$client;
  const people = await db.$count(schema.participant, eq(schema.participant.projectId, projectId));
  await sql`ALTER TABLE partner.acceptance ADD CONSTRAINT refuse_acceptance CHECK (false) NOT VALID`;
  try {
    expect((await join()).statusCode).toBe(400);
  } finally {
    await sql`ALTER TABLE partner.acceptance DROP CONSTRAINT refuse_acceptance`;
  }
  expect(await db.$count(schema.participant, eq(schema.participant.projectId, projectId))).toBe(people);
  expect(await db.$count(p.owner, eq(p.owner.projectId, projectId))).toBe(0);
  expect(await db.$count(p.code, eq(p.code.projectId, projectId))).toBe(0);
  expect(await db.$count(p.acceptance, eq(p.acceptance.projectId, projectId))).toBe(0);

  const [first, retry] = await Promise.all([join(), join()]);
  expect(first.statusCode).toBe(200);
  expect(retry.json()).toEqual(first.json());
  expect(first.json()).toMatchObject({ code: "independent10", programId, isActive: true });
  expect(await db.$count(schema.workspaceMember, eq(schema.workspaceMember.userId, userId))).toBe(0);
  expect(await db.$count(p.owner, eq(p.owner.projectId, projectId))).toBe(1);
  expect(await db.$count(p.code, eq(p.code.projectId, projectId))).toBe(1);
  expect(await db.select().from(p.acceptance).where(eq(p.acceptance.projectId, projectId))).toMatchObject([{ userId, termsId }]);
  const wallet = await app.inject({ url: `${root}/projects/${projectId}/wallet?editRecipient=true`, headers });
  expect(wallet.json()).toMatchObject({ recipient: null });
  await expect(sql`UPDATE partner.terms SET body='rewritten' WHERE id=${termsId}`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`DELETE FROM partner.acceptance WHERE terms_id=${termsId}`).rejects.toMatchObject({ code: "23514" });
  expect((await app.inject({ url, headers })).json()).toMatchObject({ state: "joined", codes: [first.json()] });
});
