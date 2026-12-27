import { partnerSchema as p, schema } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { resolveReferralCode } from "@refref/referral";
import { Effect } from "effect";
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
  await app.db.insert(schema.participant).values({ id: "collision", projectId, kind: "individual", name: "Original customer",
    externalId: another, provenance: { principal: "system:seed", operation: "historical" } });
  expect((await enroll(another)).statusCode).toBe(409);
  expect(await app.db.select().from(schema.participant).where(eq(schema.participant.id, "collision")))
    .toMatchObject([{ name: "Original customer", externalId: another }]);
  expect(await app.db.select().from(p.owner).where(eq(p.owner.participantId, "collision"))).toEqual([]);
  const [a, b] = await Promise.all([enroll(person), enroll(person)]);
  expect([a.statusCode, b.statusCode]).toEqual([200,200]);
  expect(a.json()).toEqual(b.json());
  expect(await app.db.select().from(p.owner).where(eq(p.owner.projectId, projectId))).toMatchObject([
    { userId: person, verifiedBy: actor, evidence: "verified case 2" },
  ]);
  expect(await app.db.select().from(p.acceptance).where(eq(p.acceptance.programId, programId))).toEqual([]);
});

async function independent(name: string) {
  const payload = { name, email: `${name}@partner-admin.test`, password: "synthetic-test-password",
    callbackURL: `${origin}/participant-portal/join/readers` };
  const signed = await signUpVerified(app, { headers: { origin }, payload });
  expect(signed.statusCode).toBe(200);
  const cookie = signed.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  return { origin, cookie, "x-refref-user": signed.json<{ user: { id: string } }>().user.id };
}

it("rejects foreign operators, invalid owners and crossed scopes without creating evidence, customers or codes", async () => {
  const { projectId } = world.p1;
  const programId = "enrollment-control";
  await publishFixture(app.db, projectId, programId, actor);
  const applicant = await independent("applicant"), outsider = await independent("outsider");
  await app.db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceB, role: "owner", userId: outsider["x-refref-user"] });
  await app.db.insert(schema.user).values(["unverified", "service"].map(id => ({
    id, name: id, email: `${id}@partner-admin.test`, emailVerified: id === "service",
  })));
  await app.db.insert(p.accountState).values({ userId: "service", service: true });
  const input = { ownerUserId: applicant["x-refref-user"], programId, evidence: "signed contract", externalOwnershipVerified: true };
  const operation = "partner.enrollReferrer";
  const customers = await app.db.select().from(schema.participant).where(eq(schema.participant.projectId, projectId)).orderBy(schema.participant.id);
  expect((await send(member, operation, projectId, input)).statusCode).toBe(403);
  for (const headers of [applicant, outsider]) {
    const scope = { projectId, workspaceId: world.workspaceA };
    expect((await app.inject({ ...consoleRequest(operation, scope, input), headers })).statusCode).toBe(404);
    expect((await app.inject({ ...consoleRequest("partner.selfService", scope, { programId, enabled: false }), headers })).statusCode).toBe(404);
  }
  for (const ownerUserId of ["unverified", "service", "missing"])
    expect((await send(owner, operation, projectId, { ...input, ownerUserId })).statusCode).toBe(403);
  expect((await send(owner, operation, world.p3.projectId, input)).statusCode).toBe(404);
  for (const foreign of [world.p2.programId, "missing-program"])
    expect((await send(owner, operation, projectId, { ...input, programId: foreign })).statusCode).toBe(404);
  expect(await app.db.select().from(schema.participant).where(eq(schema.participant.projectId, projectId)).orderBy(schema.participant.id)).toEqual(customers);
  expect(await app.db.select().from(p.owner).where(eq(p.owner.projectId, projectId))).toEqual([]);
  expect(await app.db.select().from(p.code).where(eq(p.code.projectId, projectId))).toEqual([]);
  expect(await app.db.select().from(p.program).where(eq(p.program.id, programId))).toMatchObject([{ selfService: true }]);
  const program = `/apps/v1/partner/programs/${programId}`;
  const [admin, personal] = await Promise.all([
    send(owner, operation, projectId, input),
    app.inject({ method: "POST", url: `${program}/join`, headers: applicant,
      payload: { termsId: `${programId}-terms`, code: "shared10", acceptRules: true } }),
  ]);
  expect(personal.statusCode).toBe(200);
  const owners = await app.db.select().from(p.owner).where(eq(p.owner.projectId, projectId));
  expect(owners).toMatchObject([{ userId: input.ownerUserId }]);
  const participantId = owners[0]!.participantId;
  expect(await app.db.select().from(p.code).where(eq(p.code.projectId, projectId)))
    .toMatchObject([{ id: personal.json().codeId, participantId }]);
  expect(await app.db.select().from(p.acceptance).where(eq(p.acceptance.projectId, projectId)))
    .toMatchObject([{ userId: input.ownerUserId, participantId, termsId: `${programId}-terms` }]);
  if (owners[0]!.verifiedBy === actor) {
    expect(admin.statusCode).toBe(200);
    expect(admin.json()).toMatchObject({ participantId, codeId: personal.json().codeId });
  } else {
    expect(owners[0]).toMatchObject({ verifiedBy: input.ownerUserId, evidence: null });
    expect(admin.statusCode).toBe(409);
  }
  for (const code of ["Ab3", "Z".repeat(32)]) {
    const payload = { code };
    const made = await app.inject({ method: "POST", url: `${program}/codes`, headers: applicant, payload });
    expect(made.json()).toMatchObject({ code: code.toLowerCase(), isActive: true });
    const check = await app.inject({ method: "POST", url: `${program}/code-availability`, headers: applicant, payload });
    expect(check.json()).toEqual({ code: code.toLowerCase(), available: false });
  }
});

it("rechecks the administrator on each read, closure and publication despite a valid session cookie", async () => {
  const { sandboxProjectId: projectId, programId } = world.p1;
  expect((await send(second, "partner.get", projectId, { programId })).statusCode).toBe(200);
  const before = await settings(world.p1);
  const publish = { programId, termsFingerprint: before.fingerprint, expectedTermsId: before.termsId,
    body: "Updated administrator agreement. ".repeat(10), confirmReviewedRules: true };
  const selected = eq(p.program.id, programId);
  const initial = await app.db.select().from(p.program).where(selected);
  const terms = await app.db.select().from(p.terms).where(eq(p.terms.programId, programId)).orderBy(p.terms.id);
  await app.db.insert(p.accountState).values({ userId: another, banned: true });
  try {
    for (const state of ["banned", "service", "unverified"]) {
      await app.db.update(p.accountState).set({ banned: state === "banned", service: state === "service" })
        .where(eq(p.accountState.userId, another));
      if (state === "unverified") await app.db.update(schema.user).set({ emailVerified: false }).where(eq(schema.user.id, another));
      expect((await send(second, "partner.selfService", projectId, { programId, enabled: false })).statusCode).toBe(403);
      expect((await send(second, "partner.get", projectId, { programId })).statusCode).toBe(403);
      expect((await send(second, "partner.publish", projectId, publish)).statusCode).toBe(403);
      expect(await app.db.select().from(p.program).where(selected)).toEqual(initial);
      expect(await app.db.select().from(p.terms).where(eq(p.terms.programId, programId)).orderBy(p.terms.id)).toEqual(terms);
    }
  } finally {
    await app.db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, another));
    await app.db.delete(p.accountState).where(eq(p.accountState.userId, another));
  }
});

it("assisted enrollment and personal acceptance preserve one owner and the complete reviewed commission stack", async () => {
  const { projectId, workspaceId } = world.p2;
  const headers = await independent("referrer");
  expect((await app.inject({ url: "/apps/v1/partner/memberships", headers })).json()).toEqual([]);
  const ownerUserId = headers["x-refref-user"];
  const proof = { ownerUserId, externalOwnershipVerified: true, evidence: "signed proof" };
  const root = "/apps/v1/partner";
  await app.db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const merchant = async (op: ConsoleOperation, input: Record<string, unknown>) => {
    const response = await send(owner, op, projectId, input);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const shell = await merchant("partner.create", { templateId: "single-sided", name: "Store" });
  const { programId } = shell;
  const extra = await merchant("partner.ruleCreate", { programId, revision: shell.revision, name: "Extra",
    type: "bonus", priority: 2, isActive: true, config: { schemaVersion: 1, trigger: { event: "purchase" },
      participantType: "referrer", reward: { type: "cash", unit: "fixed", amount: 0.25, currency: "USD" } } });
  const basis = "payable_amount", currency = "USD";
  await merchant("partner.configure", { programId, revision: extra.revision, serverTracking: true, basis, currency,
    cash: { valueType: "fixed", value: 1, currency }, stackIds: [extra.id] });
  const draft = await merchant("partner.get", { programId });
  await merchant("partner.approve", { programId, revision: draft.revision, version: draft.version, basis, currency,
    reviewedPeriod: draft.period, termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint,
    calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true });
  expect((await send(owner, "partner.selfService", projectId, { programId, enabled: true })).statusCode).toBe(409);
  const settings = await merchant("partner.settings", { programId });
  const commission = settings.economics.commission;
  expect(commission).toMatchObject({ basis, rules: [
    { priority: 100, config: { reward: { amount: 1 } } },
    { priority: 2, ruleId: extra.id, config: { reward: { amount: 0.25 } } },
  ] });
  const publication = { programId, termsFingerprint: settings.fingerprint, expectedTermsId: null,
    body: "Both displayed commissions apply. ".repeat(10), confirmReviewedRules: true };
  await app.db.update(p.rule).set({ priority: 3 }).where(eq(p.rule.id, extra.id));
  expect((await send(owner, "partner.publish", projectId, publication)).statusCode).toBe(409);
  expect(await app.db.select().from(p.terms).where(eq(p.terms.programId, programId))).toEqual([]);
  await app.db.update(p.rule).set({ priority: 2 }).where(eq(p.rule.id, extra.id));
  const { termsId } = await merchant("partner.publish", publication);
  const enroll = { programId, ...proof };
  const [first, retry] = await Promise.all([merchant("partner.enrollReferrer", enroll), merchant("partner.enrollReferrer", enroll)]);
  expect(retry).toEqual(first);
  const { codeId, code, participantId } = first;
  expect(await app.db.select().from(schema.participant).where(eq(schema.participant.externalId, ownerUserId)))
    .toMatchObject([{ id: participantId, projectId, name: null, email: null, kind: "individual" }]);
  expect(await app.db.select().from(p.owner).where(eq(p.owner.userId, ownerUserId)))
    .toMatchObject([{ projectId, participantId, verifiedBy: actor, evidence: proof.evidence }]);
  expect(await app.db.select().from(schema.workspaceMember).where(eq(schema.workspaceMember.userId, ownerUserId))).toEqual([]);
  expect(await app.db.select().from(p.acceptance).where(eq(p.acceptance.userId, ownerUserId))).toEqual([]);
  expect(await merchant("partner.verifyOwnership", { ...proof, participantId })).toEqual({ participantId, verified: true });
  expect((await send(owner, "partner.enrollReferrer", projectId, { ...enroll, evidence: "replacement" })).statusCode).toBe(409);
  expect((await send(owner, "partner.verifyOwnership", projectId, { ...proof, participantId, ownerUserId: another })).statusCode).toBe(409);
  const project = `${root}/projects/${projectId}`;
  expect((await app.inject({ url: `${root}/memberships`, headers })).json()).toMatchObject([{ projectId }]);
  const summary = await app.inject({ url: `${project}/summary`, headers });
  expect(summary.json()).toMatchObject({ projectId, programs: [{ programId, programName: "Store", status: "active",
    codes: [{ codeId, code, isActive: true }], acceptances: [] }] });
  expect((await app.inject({ url: `${project}/summary`, headers: { ...headers, "x-refref-user": actor } })).statusCode).toBe(403);
  expect((await app.inject({ url: `${root}/projects/${world.p1.projectId}/wallet`, headers })).statusCode).toBe(404);
  const wallet = (await app.inject({ url: `${project}/wallet?editRecipient=true`, headers })).json();
  expect(wallet.recipient).toBeNull();
  expect(wallet.balances.length).toBeGreaterThan(0);
  for (const balance of wallet.balances) expect(balance.availableMinor).toBe("0");
  const resolve = () => Effect.runPromise(resolveReferralCode({ id: "checkout", issuedBy: actor,
    grant: { projectId, programId, workspaceId, environment: "live", actions: ["resolve"] } },
    { productId: projectId, programId, code, customerExternalId: "next-buyer" }).pipe(Effect.provideService(Database, app.db)));
  expect(await resolve()).toMatchObject({ codeId, referrerParticipantId: participantId, commission });
  await merchant("partner.selfService", { programId, enabled: true });
  await expect(resolve()).rejects.toThrow("Current acceptance required");
  const program = `${root}/programs/${programId}`;
  const displayed = await app.inject({ headers, url: `${program}/participation` });
  expect(displayed.json()).toMatchObject({ state: "join", rules: { termsId, economics: { commission } } });
  const consent = await app.inject({ method: "POST", headers, url: `${program}/join`, payload: { termsId, acceptRules: true, code } });
  expect(consent.json()).toMatchObject({ codeId, code, isActive: true });
  expect((await resolve()).commission).toEqual(commission);
  expect(await app.db.select().from(p.acceptance).where(eq(p.acceptance.userId, ownerUserId)))
    .toMatchObject([{ participantId, termsId, programId }]);
  const secondId = "other-contract";
  await app.db.insert(p.program).values({ id: secondId, projectId, name: "Winter", templateId: "double-sided", mode: "classic", status: "active" });
  const other = { ...proof, programId: secondId };
  const assigned = await merchant("partner.enrollReferrer", other);
  expect(assigned.participantId).toBe(participantId);
  expect(assigned.codeId).not.toBe(codeId);
  await merchant("partner.setCodeActive", { codeId: assigned.codeId, isActive: false });
  expect(await merchant("partner.enrollReferrer", other)).toEqual({ ...assigned, isActive: false });
  expect((await app.inject({ url: `${project}/summary`, headers })).json().programs).toMatchObject([
    { programId, codes: [{ codeId, isActive: true }] },
    { programId: secondId, codes: [{ codeId: assigned.codeId, isActive: false }] },
  ]);
}, 60_000);
