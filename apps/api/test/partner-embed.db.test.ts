import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { legacyWidget, rotateProjectSecret } from "@refref/referral";
import { legacyWidgetDefaults } from "@refref/types";
import { and, eq, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import type { FastifyInstance } from "fastify";
import { SignJWT } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import {
  createTenantWorld, createWorkspaceProject, migratedDatabase, tableChecksums, type TenantWorld,
} from "../../../packages/coredb/test/tenant-world.js";
import { buildApp as buildRefer } from "../../refer/src/app.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";
import { widgetToken } from "./utils/fixtures.js";

const partner = "partner.example.test:4310", direct = "classic-api.example.test:4310";
const env = { ...silentProductionEnv, PARTNER_ORIGIN: `https://${partner}`, CLASSIC_API_ORIGIN: `https://${direct}`,
  CLASSIC_REFER_ORIGIN: "https://classic-refer.example.test:4310", REFERRAL_HOST_URL: "https://native-refer.example.test" };
const url = "/tracking/v1/widget/init";
const design = { ...legacyWidgetDefaults, title: "First campaign", referralLink: "https://untrusted.test/stored" };
const sandboxSecret = "sandbox-widget-test-secret";
let first: FastifyInstance, second: FastifyInstance, refer: FastifyInstance;
let db: DBType, world: TenantWorld, close: () => Promise<void>;

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_widget"), { schema });
  world = await createTenantWorld(db.$client);
  const { projectId, programId, sandboxProjectId, referrerParticipantId, referrerExternalId } = world.p1;
  await db.insert(schema.projectSecrets).values({ projectId: sandboxProjectId, clientId: "sandbox-client", clientSecret: sandboxSecret });
  await db.insert(p.projectPolicy).values([projectId, sandboxProjectId, world.p2.projectId, world.p3.projectId].map(id => ({
    projectId: id, ingress: "partner" as const, customerKind: id === world.p3.projectId ? "group" as const : "individual" as const,
  })));
  const campaign = { projectId, templateId: "single-sided", name: "Widget", mode: "classic" as const,
    status: "active", config: { widgetConfig: design, brandConfig: { landingPageUrl: `${world.p1.landingPageUrl}?lang=en#top` } } };
  // Same creation instant; the selected partner ID also exists in the native catalog.
  await db.insert(p.program).values([
    { ...campaign, id: "z-other", templateId: "double-sided", config: {} }, { ...campaign, id: programId },
    { ...campaign, id: "sandbox-program", projectId: sandboxProjectId },
    { ...campaign, id: world.p2.programId, projectId: world.p2.projectId, config: {} },
    { ...campaign, id: world.p3.programId, projectId: world.p3.projectId },
  ]);
  await db.insert(p.rule).values({ id: "first-reward", projectId, programId, name: "First", type: "cash", origin: "custom",
    priority: 1, isActive: true, config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referrer",
      reward: { type: "cash", unit: "fixed", amount: 3, currency: "EUR" } } });
  await db.insert(p.identity).values({ projectId, participantId: referrerParticipantId, kind: "individual",
    externalId: referrerExternalId, origin: "classic" });
  await db.insert(p.owner).values({ projectId, participantId: referrerParticipantId, userId: world.users.memberA.userId,
    verifiedBy: world.users.ownerA.userId, evidence: "Verified historical account" });
  const code = { projectId, programId, participantId: referrerParticipantId };
  await db.insert(p.code).values([
    { ...code, id: "c1", code: "older" }, { ...code, id: "c2", code: "oldcode" },
    { ...code, id: "c3", code: "disabled", isActive: false }, { ...code, id: "c4", code: "other", programId: "z-other" },
    { ...code, id: "c5", code: "foreign", projectId: world.p2.projectId, programId: world.p2.programId,
      participantId: world.p2.referrerParticipantId },
    { ...code, id: "c6", code: "noowner", participantId: world.p1.refereeParticipantId },
  ]);
  [first, second, refer] = await Promise.all([buildApp({ env, db }), buildApp({ env, db }), buildRefer({ env, db })]);
}, 60_000);
afterAll(async () => {
  try { await Promise.all([first?.close(), second?.close(), refer?.close()]); } finally { await close?.(); }
});

function sign(sub: string, claims: Record<string, unknown> = {}, secret = world.p1.clientSecret, typ?: string) {
  const iat = Math.floor(Date.now() / 1000);
  return new SignJWT({ productId: world.p1.projectId, sub, iat, exp: iat + 3600, ...claims })
    .setProtectedHeader({ alg: "HS256", typ }).sign(new TextEncoder().encode(secret));
}
function init(token: string, payload: Record<string, unknown> = {}, host = partner, app = first) {
  return app.inject({ method: "POST", url, headers: { host, authorization: `Bearer ${token}`, "x-forwarded-host": partner },
    payload: { productId: world.p1.projectId, ...payload } });
}
const counts = () => Promise.all([db.$count(schema.participant), db.$count(p.identity), db.$count(p.owner),
  db.$count(p.code), db.$count(p.event), db.$count(p.referral), db.$count(p.commission), db.$count(schema.programEnrollment)]);

it("widgetProfile: refuses exchanged, hybrid, out-of-window and cross-environment tokens before writes", async () => {
  const before = await tableChecksums(db.$client);
  const { projectId, programId, clientSecret, sandboxProjectId } = world.p1;
  const native = await widgetToken(programId, { secret: clientSecret });
  const legacy = await sign("receiver");
  const now = Math.floor(Date.now() / 1000);
  for (const token of [native, await sign("receiver", {}, clientSecret, "refref-widget+jwt"),
    await sign("receiver", { productId: sandboxProjectId }), await sign("receiver", {}, world.p2.clientSecret),
    await sign(" "), ...await Promise.all([{ aud: "refref-widget" }, { programId }, { participantKind: "individual" },
      { scope: "widget:read" }, { workspaceId: world.workspaceA }, { iat: now + 60 }, { exp: now + 7200 },
      { iat: now - 60, exp: now - 10 }, { iat: now - 0.1 }, { exp: now + 60.5 }, { iat: undefined }, { exp: undefined }]
      .map(extra => sign("receiver", extra)))]) {
    const denied = await init(token);
    expect(denied.statusCode).toBe(401);
    expect(denied.body).not.toContain("receiver");
    expect(denied.body).not.toContain(projectId);
  }
  expect((await first.inject({ method: "POST", url: "/v1/widget/init", headers: { authorization: `Bearer ${legacy}` } })).statusCode).toBe(401);
  expect((await init(legacy, { productId: world.p2.projectId })).statusCode).toBe(403);
  expect((await init(legacy, { productId: undefined })).statusCode).toBe(400);
  expect((await init(legacy, {}, "unknown.test")).statusCode).toBe(404);
  expect((await init(legacy, { programId: "z-other" })).statusCode).toBe(400);
  expect(await tableChecksums(db.$client)).toEqual(before);
});

it("widgetProfile: authenticates before JSON, excludes key credentials and accepts cross-site preflight without cookies", async () => {
  const origin = "https://store.example.test";
  const preflight = await first.inject({ method: "OPTIONS", url, headers: { host: direct, origin,
    "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
  expect(preflight.statusCode).toBe(204);
  expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
  expect(preflight.headers["access-control-allow-credentials"]).toBeUndefined();
  const authorization = `Bearer ${await sign("bad-body")}`;
  const post = (headers: Record<string, string>, payload = "{") => first.inject({ method: "POST", url,
    headers: { host: direct, "content-type": "application/json", ...headers }, payload });
  expect((await post({})).statusCode).toBe(401);
  expect((await post({ authorization, "x-api-key": "also-key" })).statusCode).toBe(401);
  expect((await post({ authorization })).statusCode).toBe(400);
  expect((await post({ authorization, "content-type": "text/plain" })).statusCode).toBe(415);
  expect((await post({ authorization }, "x".repeat(256 * 1024 + 1))).statusCode).toBe(413);
});

it("firstInit: binds exactly once across hosts and replicas, processes P05, and redirects only the issued code", async () => {
  const { projectId, programId, referrerParticipantId } = world.p1;
  const before = await Promise.all([db.$count(schema.touch), db.$count(schema.programEnrollment), db.$count(p.owner)]);
  const token = await sign("first-buyer", { name: "Ира", email: "buyer@example.test" });
  const body = { refcode: " OLDCODE ", participantId: referrerParticipantId };
  const [f, repeat, b] = await Promise.all([init(token, body), init(token, body, partner, second), init(token, body, direct)]);
  expect([f.statusCode, repeat.statusCode, b.statusCode]).toEqual([200, 200, 200]);
  expect(f.headers["cache-control"]).toContain("no-store");
  expect(f.json()).toEqual(repeat.json());
  const [buyer] = await db.select().from(schema.participant).where(and(eq(schema.participant.projectId, projectId),
    eq(schema.participant.externalId, "first-buyer")));
  expect(buyer).toMatchObject({ name: "Ира", email: "buyer@example.test", kind: "individual" });
  const participantId = buyer!.id;
  const codes = await db.select().from(p.code).where(eq(p.code.participantId, participantId));
  expect(codes).toMatchObject([{ isActive: true, programId, code: expect.stringMatching(/^[a-z0-9]{7}$/) }]);
  const code = codes[0]!.code;
  expect(f.json()).toEqual({ ...design, referralLink: `${env.PARTNER_ORIGIN}/r/${code}` });
  expect(b.json()).toEqual({ ...design, referralLink: `${env.CLASSIC_REFER_ORIGIN}/${code}` });
  const referrals = await db.select().from(p.referral).where(eq(p.referral.externalId, "first-buyer"));
  expect(referrals).toMatchObject([{ referrerId: referrerParticipantId, codeId: "c2", programId, appliedCode: "oldcode" }]);
  const events = await db.select().from(p.event).where(eq(p.event.participantId, participantId));
  expect(events).toMatchObject([{ mode: "classic", outcome: "processed", programId, referralId: referrals[0]!.id,
    codeId: "c2", metadata: { source: "auto" }, ruleSnapshot: { eventType: "signup" } }]);
  expect(await db.select().from(p.commission).where(eq(p.commission.eventId, events[0]!.id)))
    .toMatchObject([{ ruleId: "first-reward", amountMinor: 300n, participantId: referrerParticipantId }]);
  const link = new URL(f.json().referralLink);
  const redirect = await refer.inject({ url: `${link.pathname}?to=https://else.test`, headers: { host: link.host } });
  expect(redirect.statusCode).toBe(307);
  expect(redirect.headers.location).toBe(`${world.p1.landingPageUrl}?lang=en&refcode=${code}#top`);
  expect(await Promise.all([db.$count(schema.touch), db.$count(schema.programEnrollment), db.$count(p.owner)])).toEqual(before);
  expect((await init(token, { refcode: code })).statusCode).toBe(403);
  expect((await init(await sign("first-buyer", { name: "Updated" }), { refcode: "older" })).json()).toEqual(f.json());
  expect(await db.$count(p.referral, eq(p.referral.externalId, "first-buyer"))).toBe(1);
  expect(await db.$count(schema.participant, and(eq(schema.participant.id, participantId), eq(schema.participant.name, "Updated")))).toBe(1);
});

it("widgetProfile: rejects foreign, disabled, ownerless and self codes, missing design and a tenant without a binding", async () => {
  const before = await counts();
  for (const refcode of ["foreign", "other", "disabled", "noowner", "missing"]) {
    expect((await init(await sign(`invalid-${refcode}`), { refcode })).statusCode).toBe(403);
  }
  expect((await init(await sign(world.p1.referrerExternalId), { refcode: "older" })).statusCode).toBe(403);
  expect((await init(await sign(world.p1.refereeExternalId))).statusCode).toBe(403);
  for (const [project, status] of [[world.p2, 404], [world.p3, 403]] as const) {
    const body = { productId: project.projectId };
    expect((await init(await sign("newcomer", body, project.clientSecret), body)).statusCode).toBe(status);
  }
  expect(await counts()).toEqual(before);
});

it("completes a partial historic design, but never reuses a saved share link or accepts malformed channels", async () => {
  const { projectId, programId, clientSecret } = world.p2;
  const set = (widgetConfig: object) => db.update(p.program).set({ config: { widgetConfig }, revision: sql`${p.program.revision}+1` }).where(
    and(eq(p.program.projectId, projectId), eq(p.program.id, programId)));
  const body = { productId: projectId };
  const token = await sign("partial-design", body, clientSecret);
  try {
    await set({ enabledPlatforms: { telegram: "false" } });
    expect((await init(token, body)).statusCode).toBe(404);
    await set({ title: "Keep it", productName: "Tea", referralLink: "https://not-ours.test/" });
    const result = await init(token, body);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ title: "Keep it", productName: "Tea", shareMessage: "Join me on Tea!",
      subtitle: "Share your referral link with friends", icon: "gift", enabledPlatforms: { email: true } });
    expect(new URL(result.json().referralLink).origin).toBe(env.PARTNER_ORIGIN);
  } finally {
    await db.update(p.program).set({ config: {}, revision: sql`${p.program.revision}+1` }).where(
      and(eq(p.program.projectId, projectId), eq(p.program.id, programId)));
  }
});

it("widgetProfile: a project bearer cannot act as an operator session, even with the exact Console ID", async () => {
  const secret = "operator-test-secret";
  const { projectId, programId } = await createWorkspaceProject(db.$client, "operator", secret);
  const externalId = "opaque-subject", participantId = "operator-person", userId = world.users.ownerA.userId;
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ projectId, id: programId, templateId: "single-sided", name: "Console",
    mode: "classic", status: "active", config: { widgetConfig: design } });
  await db.insert(schema.participant).values({ projectId, id: participantId, externalId, kind: "individual",
    provenance: { principal: "system:seed", operation: "operator" } });
  await db.insert(p.owner).values({ projectId, userId, participantId, verifiedBy: userId });
  await db.insert(p.identity).values({ projectId, externalId, participantId, kind: "individual", userId, origin: "console" });
  const before = await tableChecksums(db.$client);
  for (const sub of [externalId, userId, "different-subject"]) {
    expect((await init(await sign(sub, { productId: projectId }, secret), { productId: projectId })).statusCode).toBe(403);
  }
  expect(await tableChecksums(db.$client)).toEqual(before);

  // The trusted session path still proves the identity against the operator
  // project. Even a member of the same workspace cannot substitute its user.
  const session = (actor: string, selected = programId) => db.transaction(tx =>
    legacyWidget(tx, { productId: projectId, sub: externalId }, { productId: projectId }, {
      principal: { kind: "user", workspaceId: world.workspaceA, id: actor }, programId: selected,
    }));
  await expect(session(world.users.memberA.userId)).rejects.toMatchObject({ code: "forbidden" });
  await expect(session(userId, world.p1.programId)).rejects.toMatchObject({ code: "forbidden" });
  expect(await tableChecksums(db.$client)).toEqual(before);
  const own = await session(userId);
  expect(await db.$count(p.code, and(eq(p.code.participantId, participantId), eq(p.code.code, own.code)))).toBe(1);
  expect((await init(await sign(externalId, { productId: projectId }, secret), { productId: projectId })).statusCode).toBe(403);

  const invitee = world.users.memberA.userId, sub = "second-opaque-subject";
  const open = () => db.transaction(tx => legacyWidget(tx, { productId: projectId, sub },
    { productId: projectId, refcode: own.code }, {
      principal: { kind: "user", workspaceId: world.workspaceA, id: invitee }, programId,
      async provision(tx) {
        const participantId = "second-operator-person";
        await tx.insert(schema.participant).values({ id: participantId, projectId, externalId: sub, kind: "individual",
          provenance: { principal: `user:${invitee}`, operation: "console.invite" } });
        await tx.insert(p.owner).values({ projectId, participantId, userId: invitee, verifiedBy: invitee });
        await tx.insert(p.identity).values({ projectId, participantId, externalId: sub, userId: invitee,
          kind: "individual", origin: "console" });
      },
    }));
  const [a, b] = await Promise.all([open(), open()]);
  expect(a.code).toBe(b.code);
  expect([a.eventId, b.eventId].filter(Boolean)).toHaveLength(1);
  expect(await db.select().from(p.referral).where(eq(p.referral.projectId, projectId)))
    .toMatchObject([{ referrerId: participantId, externalId: sub, name: null, email: null }]);
});

it("widgetProfile: newest active wins; a ban, consent gate or last disabled code cannot be bypassed", async () => {
  const { projectId, programId, referrerExternalId } = world.p1;
  const token = await sign(referrerExternalId);
  expect((await init(token)).json().referralLink).toBe(`${env.PARTNER_ORIGIN}/r/oldcode`);
  expect((await init(token, {}, direct)).json().referralLink).toBe(`${env.CLASSIC_REFER_ORIGIN}/oldcode`);
  const before = await counts();
  const userId = world.users.memberA.userId;
  const campaign = eq(p.program.id, programId);
  const issued = and(eq(p.code.projectId, projectId), eq(p.code.programId, programId), eq(p.code.participantId, world.p1.referrerParticipantId));
  try {
    await db.insert(p.accountState).values({ userId, banned: true });
    expect((await init(token)).statusCode).toBe(403);
    expect((await init(await sign("no-banned-owner"), { refcode: "older" })).statusCode).toBe(403);
    await db.update(p.accountState).set({ banned: false }).where(eq(p.accountState.userId, userId));
    await db.update(p.program).set({ selfService: true, revision: sql`${p.program.revision}+1` }).where(campaign);
    expect((await init(token)).statusCode).toBe(403);
    expect((await init(await sign("no-consent"))).statusCode).toBe(403);
    await db.update(p.program).set({ selfService: false, revision: sql`${p.program.revision}+1` }).where(campaign);
    await db.update(p.code).set({ isActive: false }).where(issued);
    expect((await init(token)).statusCode).toBe(403);
    expect(await counts()).toEqual(before);
  } finally {
    await db.update(p.accountState).set({ banned: false }).where(eq(p.accountState.userId, userId));
    await db.update(p.program).set({ selfService: false, revision: sql`${p.program.revision}+1` }).where(campaign);
    await db.update(p.code).set({ isActive: true }).where(and(issued, sql`${p.code.id} in ('c1','c2')`));
  }
});

it("firstInit: a later code cannot attribute an existing subject; restricted campaigns do not create signups", async () => {
  const token = await sign("late-code");
  const initial = await init(token);
  expect(initial.statusCode).toBe(200);
  const before = await counts();
  expect((await init(token, { refcode: "oldcode" })).json()).toEqual(initial.json());
  const campaign = eq(p.program.id, world.p1.programId);
  const [saved] = await db.select().from(p.program).where(campaign);
  const config = { widgetConfig: design };
  try {
    for (const patch of [{ serverTracking: true }, { config: { ...config, serverTracking: {} } },
      { config: { ...config, rewardConfig: { firstPaidOnly: true } } }, { mode: "offer" as const }, { mode: "frozen" as const }]) {
      await db.update(p.program).set({ mode: "classic", serverTracking: false, config, ...patch,
        revision: sql`${p.program.revision}+1` }).where(campaign);
      expect((await init(await sign("restricted"), { refcode: "oldcode" })).statusCode).toBe(403);
    }
    expect(await counts()).toEqual(before);
  } finally {
    await db.update(p.program).set({ mode: "classic", serverTracking: false, config: saved!.config,
      revision: sql`${p.program.revision}+1` }).where(campaign);
  }
});

it("firstInit: rolls back the entire binding on an unprovable P05 signup and never rebinds an imported referral", async () => {
  const { projectId, programId, referrerParticipantId } = world.p1;
  await db.insert(p.referral).values({ id: "unmapped", projectId, programId, referrerId: referrerParticipantId,
    externalId: "imported-buyer", codeId: "c1", appliedCode: "older" });
  const selected = eq(p.rule.id, "first-reward");
  try {
    await db.update(p.rule).set({ origin: "unresolved" }).where(selected);
    const before = await tableChecksums(db.$client);
    const body = { refcode: "oldcode" };
    expect((await init(await sign("imported-buyer"), body)).statusCode).toBe(403);
    const broken = await init(await sign("cannot-admit"), body);
    expect(broken.statusCode).toBe(500);
    expect(broken.body).not.toContain("cannot-admit");
    expect(await tableChecksums(db.$client)).toEqual(before);
  } finally {
    await db.update(p.rule).set({ origin: "custom" }).where(selected);
  }
});

it("widgetProfile: cuts over the Sandbox secret immediately without accepting Live signatures", async () => {
  const projectId = world.p1.sandboxProjectId, body = { productId: projectId };
  const token = await sign("sandbox-only", body, sandboxSecret);
  const initial = await init(token, body);
  expect(initial.statusCode).toBe(200);
  const rotated = await Effect.runPromise(rotateProjectSecret({ workspaceId: world.workspaceA,
    kind: "user", id: world.users.ownerA.userId }, { projectId }).pipe(Effect.provideService(Database, db)));
  expect((await init(token, body, direct, second)).statusCode).toBe(401);
  expect((await init(await sign("sandbox-only", body), body)).statusCode).toBe(401);
  expect((await init(await sign("sandbox-only", body, rotated.clientSecret), body, partner, second)).json()).toEqual(initial.json());
  expect(await db.$count(schema.participant, and(eq(schema.participant.projectId, world.p1.projectId),
    eq(schema.participant.externalId, "sandbox-only")))).toBe(0);
});

it("widgetLimits: both hosts and replicas share per-subject and aggregate project limits and fail closed", async () => {
  const token = await sign("limited-subject");
  const firstRequest = await init(token);
  expect(firstRequest.statusCode).toBe(200);
  const person = like(schema.requestLimit.key, "partner:widget:participant:%");
  const project = eq(schema.requestLimit.key, `partner:widget:project:${world.p1.projectId}`);
  try {
    await db.update(schema.requestLimit).set({ count: 59 }).where(person);
    expect((await init(token, {}, direct, second)).statusCode).toBe(200);
    const denied = await init(token);
    expect(denied.statusCode).toBe(429);
    expect(Number(denied.headers["retry-after"])).toBeGreaterThan(0);
    expect((await init(await sign("another-subject"))).statusCode).toBe(200);
    await db.update(schema.requestLimit).set({ count: 10_000 }).where(project);
    expect((await init(await sign("fresh"), {}, direct, second)).statusCode).toBe(429);
    await db.update(schema.requestLimit).set({ count: 2_147_483_647 }).where(project);
    expect((await init(await sign("fresh"))).statusCode).toBe(503);
    expect(await db.$count(schema.participant, eq(schema.participant.externalId, "fresh"))).toBe(0);
  } finally {
    await db.update(schema.requestLimit).set({ resetAt: new Date(0) }).where(person);
    await db.update(schema.requestLimit).set({ resetAt: new Date(0) }).where(project);
  }
});
