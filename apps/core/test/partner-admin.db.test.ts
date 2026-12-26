import { partnerSchema as p, schema } from "@refref/coredb";
import { type ConsoleOperation, consoleContracts } from "@refref/api-contracts/apps/v1";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { publishFixture } from "../../../packages/referral/test/partner-portal-fixture.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test";
let cluster: Awaited<ReturnType<typeof startPostgres>>;
let world: TenantWorld, app: FastifyInstance;
let owner: string, member: string, second: string;
let person: string, actor: string, another: string;

async function login(role: "admin" | "owner" | "member") {
  const session = await signUpVerified(app, { headers: { origin },
    payload: { email: `${role}@partner-admin.test`, password: "synthetic-test-password", name: role } });
  expect(session.statusCode).toBe(200);
  const userId = session.json<{ user: { id: string } }>().user.id;
  await app.db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceA, userId, role });
  return [session.cookies.map(({ name, value }) => `${name}=${value}`).join("; "), userId] as const;
}

beforeAll(async () => {
  cluster = await startPostgres();
  const sql = await migratedDatabase(cluster, "partner_admin");
  world = await createTenantWorld(sql);
  app = await buildApp({ db: drizzle(sql, { schema }), sendEmail: testEmailSender,
    env: parseEnv({ NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
      CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
      DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false" }) });
  [owner, actor] = await login("owner");
  [second, another] = await login("admin");
  [member, person] = await login("member");
  for (const project of [world.p1, world.p2]) {
    await publishFixture(app.db, project.sandboxProjectId, project.programId, actor);
    await app.db.insert(schema.participant).values({ id: `individual-${project.programId}`,
      projectId: project.sandboxProjectId, kind: "individual", externalId: "same-customer-id",
      provenance: { principal: "system:seed", operation: "historical" } });
  }
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await cluster?.close(); } });

function send(cookie: string, operation: ConsoleOperation, projectId: string, input: Record<string, unknown> = {}) {
  return app.inject({ ...consoleRequest(operation, { workspaceId: world.workspaceA, projectId }, input),
    headers: { origin, cookie, "x-refref-user": cookie === owner ? actor : cookie === second ? another : person } });
}
async function settings(project: TenantWorld["p1"]) {
  const response = await send(owner, "partner.settings", project.sandboxProjectId, { programId: project.programId });
  expect(response.statusCode).toBe(200);
  return consoleContracts["partner.settings"].response.parse(response.json());
}

it("publishReviewed: changing period or any effective rule invalidates the viewed fingerprint", async () => {
  const { sandboxProjectId: projectId, programId } = world.p1;
  const initial = await settings(world.p1);
  const input = { programId, body: "Reviewed terms. ".repeat(20), termsFingerprint: initial.fingerprint,
    expectedTermsId: initial.termsId, confirmReviewedRules: true };
  const publish = (patch: Record<string, unknown>) => send(owner, "partner.publish", projectId, { ...input, ...patch });
  expect((await send(member, "partner.publish", projectId, input)).statusCode).toBe(403);
  for (const expected of [undefined, another]) {
    const stale = await app.inject({ ...consoleRequest("partner.publish", { workspaceId: world.workspaceA, projectId }, input),
      headers: { origin, cookie: owner, ...(expected && { "x-refref-user": expected }) } });
    expect(stale.statusCode).toBe(403);
  }
  for (const foreign of [world.p1.projectId, world.p2.sandboxProjectId, world.p3.sandboxProjectId])
    expect((await send(owner, "partner.publish", foreign, input)).statusCode).toBe(404);
  for (const patch of [{ confirmReviewedRules: false }, { body: " ".repeat(200) }, { body: "a".repeat(30001) },
    { approvedEconomics: { currency: "RUB" } }, { actorId: another }]) expect((await publish(patch)).statusCode).toBe(400);
  await app.db.update(p.program).set({ revision: 2, endDate: new Date("2100-01-01T00:00:00Z") }).where(eq(p.program.id, programId));
  expect((await publish({})).statusCode).toBe(409);
  const previous = await settings(world.p1);
  await app.db.update(p.rule).set({ priority: 2 }).where(eq(p.rule.id, `${programId}-rule-0`));
  expect((await publish({ termsFingerprint: previous.fingerprint })).statusCode).toBe(409);
  // Reading a changed fingerprint cannot authorize altered financial terms.
  const changed = await settings(world.p1);
  expect((await publish({ termsFingerprint: changed.fingerprint })).statusCode).toBe(409);
  await app.db.update(p.rule).set({ priority: 0 }).where(eq(p.rule.id, `${programId}-rule-0`));
  await app.db.update(p.program).set({ revision: 3, endDate: null }).where(eq(p.program.id, programId));
  const current = await settings(world.p1);
  const body = "A".repeat(200);
  const reviewed = { ...input, body, termsFingerprint: current.fingerprint };
  const other = { ...reviewed, body: "B".repeat(200) };
  const results = await Promise.all([publish(reviewed), send(second, "partner.publish", projectId, other)]);
  expect(results.map(x => x.statusCode).sort()).toEqual([200,409]);
  const first = results.find(x => x.statusCode === 200)!;
  const retry = first === results[0] ? await publish(reviewed) : await send(second, "partner.publish", projectId, other);
  expect(retry.statusCode).toBe(200);
  expect(retry.json().termsId).toBe(first.json().termsId);
  const published = await app.db.select().from(p.terms).where(eq(p.terms.programId, programId));
  expect(published).toHaveLength(2);
  expect(published.find(t => t.id === initial.termsId)?.endDate).toBeNull();
  expect(published.find(t => t.id === first.json().termsId)?.publishedBy).toBe(first === results[0] ? actor : another);
});

it("assisted enrollment: verified ownership cannot transfer, issue twice or imply consent", async () => {
  const { sandboxProjectId: projectId, programId } = world.p2;
  const participantId = `individual-${programId}`;
  const proof = { ownerUserId: person, participantId, externalOwnershipVerified: true, evidence: "signed case 1" };
  const verify = (patch: Record<string, unknown>) => send(owner, "partner.verifyOwnership", projectId, { ...proof, ...patch });
  expect((await verify({ externalOwnershipVerified: false })).statusCode).toBe(400);
  expect((await verify({ participantId: `individual-${world.p1.programId}` })).statusCode).toBe(404);
  expect((await verify({})).statusCode).toBe(200);
  expect((await verify({ ownerUserId: another })).statusCode).toBe(409);
  expect((await verify({ evidence: "different" })).statusCode).toBe(409);
  const enroll = () => send(owner, "partner.enrollReferrer", projectId, { programId, ownerUserId: person, evidence: proof.evidence, externalOwnershipVerified: true });
  const [a,b] = await Promise.all([enroll(), enroll()]);
  expect([a.statusCode, b.statusCode]).toEqual([200,200]);
  expect(a.json().codeId).toBe(b.json().codeId);
  expect(await app.db.select().from(p.code).where(eq(p.code.programId, programId))).toHaveLength(1);
  expect(await app.db.select().from(p.acceptance).where(eq(p.acceptance.programId, programId))).toEqual([]);
  const toggle = (enabled: boolean) => send(owner, "partner.selfService", projectId, { programId, enabled });
  expect((await toggle(false)).statusCode).toBe(200);
  expect((await toggle(true)).statusCode).toBe(200);
  expect(await app.db.select().from(p.program).where(eq(p.program.id, programId))).toMatchObject([
    { selfService: true, config: { selfService: { enabled: true, termsId: `${programId}-terms` } } },
  ]);
  await app.db.update(p.program).set({ revision: 4, status: "archived" }).where(eq(p.program.id, programId));
  expect((await toggle(false)).statusCode).toBe(200);
  expect((await toggle(true)).statusCode).toBe(409);
  const patch = { codeId: a.json().codeId, isActive: false };
  expect((await send(owner, "partner.setCodeActive", world.p1.sandboxProjectId, patch)).statusCode).toBe(404);
  expect((await send(owner, "partner.setCodeActive", projectId, patch)).json()).toMatchObject(patch);
});

it("assisted enrollment: a fresh verified person gets exactly one individual; an existing alias is not silently claimed", async () => {
  const { sandboxProjectId: projectId, programId } = world.p1;
  const enroll = (ownerUserId: string) => send(owner, "partner.enrollReferrer", projectId, {
    ownerUserId, programId, externalOwnershipVerified: true, evidence: "verified case 2",
  });
  expect((await enroll(actor)).statusCode).toBe(403);
  await app.db.insert(schema.participant).values({ id: "collision", projectId, kind: "individual",
    externalId: another, provenance: { principal: "system:seed", operation: "historical" } });
  expect((await enroll(another)).statusCode).toBe(409);
  const [a, b] = await Promise.all([enroll(person), enroll(person)]);
  expect([a.statusCode, b.statusCode]).toEqual([200,200]);
  expect(a.json()).toEqual(b.json());
  expect(await app.db.select().from(p.owner).where(eq(p.owner.projectId, projectId))).toMatchObject([
    { userId: person, verifiedBy: actor, evidence: "verified case 2" },
  ]);
  expect(await app.db.select().from(p.acceptance).where(eq(p.acceptance.programId, programId))).toEqual([]);
});
