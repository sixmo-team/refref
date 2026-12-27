import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { legacyWidgetDefaults } from "@refref/types";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test", partner = "https://partner.example.test";
const projectId = "installation-live", programId = "installation-classic";
const operator = "operator", alpha = "alpha", beta = "beta";
const widgetConfig = { ...legacyWidgetDefaults, referralLink: "https://untrusted.test/stored" };
let db: DBType, app: FastifyInstance, close: () => Promise<void>;
function server(id?: string) {
  return buildApp({ db, sendEmail: testEmailSender, env: parseEnv({
    NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent", REFERRAL_WORKER_ENABLED: "false",
    CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin, PARTNER_ORIGIN: partner,
    DATABASE_URL: "postgres://localhost/unused", DISABLE_SIGN_UP: "false",
    ...(id && { CONSOLE_INVITE_PROJECT_ID: projectId, CONSOLE_INVITE_PROGRAM_ID: id }),
  }) });
}

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "console_invite"), { schema });
  await db.insert(schema.workspace).values([operator, alpha, beta].map(id => ({ id, name: id, slug: id })));
  await db.transaction(async tx => {
    const project = { workspaceId: operator, name: "Installation", url: "https://app.test" };
    await tx.insert(schema.project).values({ ...project, id: projectId, slug: projectId, environment: "live" });
    await tx.insert(schema.project).values({ ...project, slug: "installation-sandbox", environment: "sandbox", liveProjectId: projectId });
  });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ projectId, id: programId, name: "Invite", templateId: "single-sided",
    mode: "classic", status: "active", config: { widgetConfig, brandConfig: { landingPageUrl: "https://app.test/" } } });
  await db.insert(p.rule).values({ projectId, programId, id: "signup", name: "Signup", type: "cash", origin: "custom",
    isActive: true, priority: 1, config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referrer",
      reward: { type: "cash", unit: "fixed", amount: 3, currency: "EUR" } } });
  app = await server(programId);
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await close?.(); } });

async function login(name: string, workspaceId = alpha, portal = false) {
  const payload = { email: `${name}@console.test`, name, password: "synthetic-test-password",
    ...(portal && { callbackURL: `${origin}/participant-portal/join/${programId}` }) };
  const result = await signUpVerified(app, { headers: { origin }, payload });
  expect(result.statusCode).toBe(200);
  const userId = result.json<{ user: { id: string } }>().user.id;
  const cookie = result.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  await db.insert(schema.workspaceMember).values({ userId, workspaceId, role: "member" });
  return { workspaceId, userId, headers: { origin, cookie, "x-refref-user": userId } };
}
interface Session { workspaceId: string; userId: string; headers: Record<string, string> }
function invite(actor: Session, body = {}, target = app) {
  return target.inject({ ...consoleRequest("console.invite", actor, body), headers: actor.headers });
}
const counts = () => Promise.all([db.$count(schema.participant), db.$count(p.identity), db.$count(p.owner),
  db.$count(p.code), db.$count(p.referral), db.$count(p.event), db.$count(p.commission), db.$count(p.acceptance)]);

it("consoleInvite: only the current admitted person and workspace can opt in, never a body identity", async () => {
  const a = await login("member"), portal = await login("portal", beta, true);
  const service = await login("service"), banned = await login("banned");
  await db.insert(p.accountState).values([{ userId: service.userId, service: true }, { userId: banned.userId, banned: true }]);
  const before = await counts();
  const request = consoleRequest("console.invite", a);
  expect((await app.inject({ ...request, headers: { origin } })).statusCode).toBe(401);
  for (const headers of [{ ...a.headers, origin: "http://auth.test" }, { origin, cookie: a.headers.cookie },
    { ...a.headers, "x-refref-user": service.userId }])
    expect((await app.inject({ ...request, headers })).statusCode).toBe(403);
  for (const actor of [portal, service, banned]) expect((await invite(actor)).statusCode).toBe(403);
  expect((await invite({ ...a, workspaceId: beta })).statusCode).toBe(404);
  for (const body of [{ projectId }, { programId }, { participantId: "mine" }, { sub: portal.userId },
    { userId: a.userId }, { refcode: "../abc" }])
    expect((await invite(a, body)).statusCode).toBe(400);
  for (const [id, status] of [[undefined, 404], ["other-program", 403]] as const) {
    const alternate = await server(id);
    try { expect((await invite(a, {}, alternate)).statusCode).toBe(status); }
    finally { await alternate.close(); }
  }
  expect(await counts()).toEqual(before);
});

it("consoleInvite: simultaneous first opens create one verified opaque subject, referral, signup and reward", async () => {
  const sender = await login("sender", beta), recipient = await login("recipient");
  const first = await invite(sender);
  expect(first.statusCode).toBe(200);
  const link = first.json<{ referralLink: string }>().referralLink;
  expect(link.startsWith(`${partner}/r/`)).toBe(true);
  expect(first.json()).toEqual({ ...widgetConfig, referralLink: link });
  const refcode = link.split("/").at(-1)!;
  expect(await db.$count(p.owner, eq(p.owner.userId, recipient.userId))).toBe(0);
  const [a, b] = await Promise.all([invite(recipient, { refcode }), invite(recipient, { refcode })]);
  expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
  expect(a.json()).toEqual(b.json());
  expect(a.headers["cache-control"]).toBe("private, no-store");
  expect(a.json().referralLink).not.toBe(link);
  expect((await invite(recipient, { refcode: "unrelated" })).json()).toEqual(a.json());
  const rows = await db.select().from(p.identity).where(eq(p.identity.userId, recipient.userId));
  expect(rows).toMatchObject([{ origin: "console", projectId, kind: "individual" }]);
  const { participantId, externalId } = rows[0]!;
  expect(externalId).not.toBe(recipient.userId);
  expect(await db.select().from(schema.participant).where(eq(schema.participant.id, participantId)))
    .toMatchObject([{ name: null, email: null, externalId, provenance: { principal: `user:${recipient.userId}` } }]);
  expect(await db.select().from(p.owner).where(eq(p.owner.userId, recipient.userId))).toMatchObject([{ participantId }]);
  expect(await db.$count(p.code, and(eq(p.code.participantId, participantId), eq(p.code.isActive, true)))).toBe(1);
  expect(await db.select().from(p.event).where(eq(p.event.participantId, participantId)))
    .toMatchObject([{ programId, outcome: "processed", metadata: { source: "auto" } }]);
  expect(await db.select().from(p.referral).where(eq(p.referral.externalId, externalId)))
    .toMatchObject([{ appliedCode: refcode, name: null, email: null }]);
  expect(await db.$count(p.commission, eq(p.commission.programId, programId))).toBe(1);
  expect(await db.$count(schema.programEnrollment)).toBe(0);
  expect(await db.$count(schema.workspaceMember, eq(schema.workspaceMember.workspaceId, operator))).toBe(0);
});

it("consoleInvite: a matching user ID or owner alone is not a Console import map", async () => {
  const actor = await login("historical"), userId = actor.userId, participantId = "imported-owner";
  await db.insert(schema.participant).values({ id: participantId, projectId, kind: "individual", externalId: userId,
    provenance: { principal: "system:transfer", operation: "import" } });
  expect((await invite(actor)).statusCode).toBe(409);
  await db.insert(p.owner).values({ projectId, participantId, userId, verifiedBy: userId });
  expect((await invite(actor)).statusCode).toBe(409);
  await db.insert(p.identity).values({ projectId, participantId, userId, origin: "console", kind: "individual", externalId: userId });
  await db.insert(p.code).values({ id: "imported-code", projectId, programId, participantId, code: "original" });
  const before = await counts();
  expect((await invite(actor)).json().referralLink).toBe(`${partner}/r/original`);
  expect(await counts()).toEqual(before);
});

it("consoleInvite: an old login alias cannot create another subject or claim a renamed one", async () => {
  const actor = await login("retired"), userId = actor.userId, participantId = "renamed-owner";
  const newExternalId = "different-customer";
  await db.insert(schema.participant).values({ id: participantId, projectId, kind: "individual", externalId: userId,
    provenance: { principal: "system:transfer", operation: "import" } });
  await db.transaction(async tx => {
    await tx.insert(schema.participantRekey).values({ projectId, participantId, kind: "individual",
      previousExternalId: userId, newExternalId, principal: "system:transfer" });
    await tx.update(schema.participant).set({ externalId: newExternalId }).where(eq(schema.participant.id, participantId));
  });
  const before = await counts();
  expect((await invite(actor)).statusCode).toBe(409);
  expect(await counts()).toEqual(before);
});

it("consoleInvite: no implicit acceptance, server tracking, foreign sales scope or client integration", async () => {
  const actor = await login("ineligible");
  const before = await counts();
  const revision = sql`${p.program.revision} + 1`;
  for (const patch of [{ selfService: true }, { serverTracking: true }]) {
    await db.update(p.program).set({ ...patch, revision }).where(eq(p.program.id, programId));
    try { expect((await invite(actor)).statusCode).toBe(403); }
    finally {
      await db.update(p.program).set({ selfService: false, serverTracking: false, revision }).where(eq(p.program.id, programId));
    }
  }
  await db.insert(schema.apikey).values({ referenceId: operator, configId: "live", enabled: true, key: "integration-test-only",
    permissions: JSON.stringify({ projects: ["*"], intake: ["write"] }) });
  try { expect((await invite(actor)).statusCode).toBe(403); }
  finally { await db.delete(schema.apikey).where(eq(schema.apikey.referenceId, operator)); }
  await db.insert(p.purchaseDomain).values({ projectId, id: "merchant", engine: "partner", evidence: "Approved sales mapping" });
  expect((await invite(actor)).statusCode).toBe(403);
  expect(await counts()).toEqual(before);
});
