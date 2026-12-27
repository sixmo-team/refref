import { type ConsoleOperation, consoleContracts } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";
import { signHandoff, verifyHandoff } from "../../../packages/referral/src/tokens.js";

const origin = "http://app.test";
let cluster: Awaited<ReturnType<typeof startPostgres>>;
let world: TenantWorld;
let app: FastifyInstance;
let owner: string, member: string, memberId: string;

async function login(role: "owner" | "member" | "admin") {
  const session = await signUpVerified(app, {
    headers: { origin },
    payload: { email: `${role}@onboarding.test`, password: "synthetic-test-password", name: role },
  });
  expect(session.statusCode).toBe(200);
  const { user } = session.json<{ user: { id: string } }>();
  await app.db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceA, userId: user.id, role });
  if (role === "member") memberId = user.id;
  return session.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
}

beforeAll(async () => {
  cluster = await startPostgres();
  const sql = await migratedDatabase(cluster, "merchant");
  world = await createTenantWorld(sql);
  app = await buildApp({
    db: drizzle(sql, { schema }), sendEmail: testEmailSender,
    env: parseEnv({
      NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
      CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
      DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false",
    }),
  });
  owner = await login("owner");
  member = await login("member");
}, 60_000);
afterAll(async () => {
  try { await app?.close(); } finally { await cluster?.close(); }
});

function send(cookie: string, operation: ConsoleOperation, projectId?: string, input?: Record<string, unknown>) {
  return app.inject({
    ...consoleRequest(operation, { workspaceId: world.workspaceA, projectId }, input),
    headers: { origin, cookie },
  });
}

async function create(input: Record<string, unknown>) {
  const result = await send(owner, "project.create", undefined, input);
  expect(result.statusCode).toBe(200);
  return consoleContracts["project.create"].response.parse(result.json());
}

async function reload(projectId: string) {
  const result = await send(member, "project.get", projectId);
  expect(result.statusCode).toBe(200);
  return consoleContracts["project.get"].response.parse(result.json());
}

it("Анкета: only the Live project receives answers; member updates cannot overwrite them", async () => {
  const onboarding = {
    appType: "mobile_app", useCase: ["referrals", "affiliates"],
    paymentProvider: "other", otherPaymentProvider: "  Local  ",
  };
  const input = { name: "Merchant", url: "https://shop.test", onboarding };
  expect((await send(member, "project.create", undefined, input)).statusCode).toBe(403);
  expect((await send(owner, "project.create", undefined, {
    ...input, onboarding: { ...onboarding, otherPaymentProvider: "  " },
  })).statusCode).toBe(400);
  const live = await create(input);
  expect(live.clientId !== live.sandbox.clientId && live.clientSecret !== live.sandbox.clientSecret).toBe(true);
  expect(live.sandbox.metadata).toBeNull();
  expect((await send(member, "project.update", live.id, { name: "Renamed" })).statusCode).toBe(200);
  const saved = await reload(live.id);
  expect(saved.name).toBe("Renamed");
  expect(saved.url).toBe(input.url);
  expect(JSON.parse(saved.metadata ?? "null")).toEqual({ refref: {
    appType: "mobile_app", useCase: "referrals,affiliates", paymentProvider: "Local",
    onboardingCompleted: true, onboardingStep: 5,
  } });
  expect(await reload(live.sandbox.id)).toMatchObject({ name: "Renamed", metadata: null });
});

it("Проект без сайта: keep quick creation, refuse URL injection and foreign scope", async () => {
  const quick = await create({ name: "Quick" });
  expect([quick.url, quick.metadata, quick.sandbox.url]).toEqual([null, null, null]);
  const invalid = await send(owner, "project.update", quick.id, { url: "javascript:alert(1)" });
  expect(invalid.statusCode).toBe(400);
  expect((await reload(quick.id)).url).toBeNull();
  const foreign = await send(owner, "project.update", world.p3.projectId, { url: null });
  expect(foreign.statusCode).toBe(404);
});

it("Снять URL: keep Sandbox, block a dependent link until its destination changes", async () => {
  const live = await create({ name: "Separate sites", url: "https://shop.test" });
  const sandboxUrl = "https://test.shop.test";
  const update = (id: string, url: string | null) => send(member, "project.update", id, { url });
  expect((await update(live.sandbox.id, sandboxUrl)).statusCode).toBe(200);
  expect((await update(live.id, null)).statusCode).toBe(200);
  expect((await reload(live.id)).url).toBeNull();
  expect((await reload(live.sandbox.id)).url).toBe(sandboxUrl);

  const { projectId, reflinkId, landingPageUrl } = world.p1;
  const site = "https://secondary.example.test";
  expect((await update(projectId, site)).statusCode).toBe(200);
  const point = (destinationUrl: string) => send(owner, "links.update", projectId, { linkId: reflinkId, destinationUrl });
  expect((await point(`${site}/shop`)).statusCode).toBe(200);
  expect((await update(projectId, null)).statusCode).toBe(409);
  expect((await reload(projectId)).url).toBe(site);
  expect((await point(landingPageUrl)).statusCode).toBe(200);
  expect((await update(projectId, null)).statusCode).toBe(200);
  expect((await point(`${site}/shop`)).statusCode).toBe(400);
});

it("Код без имени: two engines, a single old customer, literal matches and scoped POST", async () => {
  const { projectId, programId, referrerParticipantId, referrerExternalId, refCode } = world.p1;
  const search = (query: string, project = projectId, source = origin) => {
    const route = consoleRequest("partner.search", { workspaceId: world.workspaceA, projectId: project }, { query });
    expect(route.method).toBe("POST");
    expect(route.url).not.toContain("?");
    return app.inject({ ...route, headers: { origin: source, cookie: member, "x-refref-user": memberId } });
  };
  const native = await search(refCode);
  expect(native.statusCode).toBe(200);
  expect(native.headers["cache-control"]).toBe("private, no-store");
  expect(native.json().participants).toMatchObject([{ id: referrerParticipantId, externalId: referrerExternalId, kind: "individual" }]);
  await app.db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await app.db.insert(p.program).values({ projectId, id: programId, name: "Program", templateId: "single-sided",
    mode: "classic", status: "active", config: { secret: "not-for-search" } });
  await app.db.insert(p.code).values(["bluesearch", "bluesearch2"].map(code => ({
    id: code, projectId, programId, participantId: referrerParticipantId, code,
  })));
  const [person] = native.json().participants;
  const prior = await app.db.query.participant.findFirst({ where: (t, { eq }) => eq(t.id, person.id) });
  await app.db.insert(schema.participant).values(Array.from({ length: 250 }, (_, i) => ({
    id: `recent-${i}`, projectId, externalId: `recent-${i}`, kind: "individual" as const,
    name: `Recent ${i} bluesearch2`, provenance: prior!.provenance,
  })));
  const result = await search("  BlueSEARCH2 ");
  expect(result.json().participants).toHaveLength(5);
  expect(result.json().participants[0]).toEqual(person);
  expect((await search("bluesear")).json().participants.filter((x: { id: string }) => x.id === person.id)).toHaveLength(1);
  expect((await search("program")).json().programs).toEqual([
    { id: programId, source: "partner", name: "Program" },
    { id: programId, source: "core", name: expect.stringContaining("Program") },
  ]);
  for (const q of ["%", "_", "\\", world.p3.refCode])
    expect((await search(q)).json()).toEqual({ participants: [], programs: [] });
  expect((await search("bluesearch", world.p2.projectId)).json().participants).toEqual([]);
  expect((await search("bluesearch", world.p3.projectId)).statusCode).toBe(404);
  expect((await search("abc", projectId, "https://foreign.test")).statusCode).toBe(403);
  for (const q of [" ", "x".repeat(101)]) expect((await search(q)).statusCode).toBe(400);
});
it("memberCatalog: only this project's program summaries and referral counts, never admin settings", async () => {
  const { projectId, sandboxProjectId, programId, referrerParticipantId } = world.p2;
  await app.db.insert(p.projectPolicy).values([projectId, sandboxProjectId].map(id => ({
    projectId: id, ingress: "partner" as const, customerKind: "individual" as const,
  })));
  await app.db.insert(p.program).values([
    { projectId, id: programId, name: "Readers", mode: "classic", templateId: "single-sided", status: "active",
      selfService: true, config: { privateNote: "private" } },
    { projectId, id: "archive", name: "Archive", mode: "frozen", templateId: "double-sided", status: "archived" },
    { projectId: sandboxProjectId, id: "sandbox", name: "Sandbox", mode: "classic", templateId: "single-sided", status: "pending_setup" },
  ]);
  await app.db.insert(p.referral).values(["a", "b"].map(id => ({
    id, externalId: id, projectId, programId, referrerId: referrerParticipantId,
  })));
  const catalog = await send(member, "partner.catalog", projectId);
  expect(catalog.statusCode).toBe(200);
  expect(catalog.json()).toEqual([
    { id: "archive", name: "Archive", mode: "frozen", templateId: "double-sided", status: "archived", referrals: 0 },
    { id: programId, name: "Readers", mode: "classic", templateId: "single-sided", status: "active", referrals: 2 },
  ]);
  expect((await send(owner, "partner.catalog", sandboxProjectId)).json()).toMatchObject([{ id: "sandbox", referrals: 0 }]);
  expect((await send(member, "partner.catalog", world.p3.projectId)).statusCode).toBe(404);
  expect((await send(member, "partner.list", projectId)).statusCode).toBe(403);
  expect((await send(member, "partner.settings", projectId, { programId })).statusCode).toBe(403);
});

it("rejects unsafe project edits without altering either side or implicitly clearing an existing site", async () => {
  const pair = await create({ name: "Brand", url: "https://shop.test" });
  const snapshots = () => Promise.all([reload(pair.id), reload(pair.sandbox.id)]);
  const before = await snapshots();
  for (const patch of [{ url: "ftp://shop.test" }, { logo: "http://shop.test/logo.svg" }, { brandColor: "teal" }]) {
    expect((await send(member, "project.update", pair.id, { name: "Changed", ...patch })).statusCode).toBe(400);
    expect(await snapshots()).toEqual(before);
  }
});

it("lists two authorized pairs, counts the chosen product separately and protects each signing secret", async () => {
  const admin = await login("admin");
  const user = async (cookie: string) => (await app.inject({ url: "/api/auth/get-session", headers: { cookie } }))
    .json<{ user: { id: string } }>().user.id;
  const ownerId = await user(owner);
  const adminId = await user(admin);
  const workspaceId = "selected-shop";
  await app.db.insert(schema.workspace).values({ id: workspaceId, name: "Selected", slug: workspaceId });
  await app.db.insert(schema.workspaceMember).values([
    { workspaceId, userId: ownerId, role: "owner" }, { workspaceId, userId: adminId, role: "admin" },
    { workspaceId, userId: memberId, role: "member" },
  ]);
  const call = (cookie: string, operation: ConsoleOperation, projectId?: string, data?: Record<string, unknown>) =>
    app.inject({ ...consoleRequest(operation, { workspaceId, projectId }, data), headers: { origin, cookie } });
  const pair = async (name: string) => consoleContracts["project.create"].response.parse(
    (await call(owner, "project.create", undefined, { name, url: `https://${name}.test` })).json());
  const first = await pair("original");
  const target = await pair("selected");
  const ids = [first.id, target.id];
  expect(new Set([first, first.sandbox, target, target.sandbox].map(row => row.clientSecret)).size).toBe(4);
  const list = await call(member, "project.getAll");
  expect(list.body).not.toMatch(/clientSecret|clientId/);
  const projects = consoleContracts["project.getAll"].response.parse(list.json());
  expect(projects.map(row => row.id).sort()).toEqual([...ids].sort());
  expect(projects.find(row => row.id === target.id)?.sandbox.id).toBe(target.sandbox.id);
  const before = await app.db.$count(schema.project);
  expect((await call(member, "project.create", undefined, { name: "Escalation" })).statusCode).toBe(403);
  expect(await app.db.$count(schema.project)).toBe(before);
  expect((await call(member, "project.getAll")).json()).toEqual(list.json());
  const directory = consoleRequest("project.getAll", { workspaceId });
  expect((await app.inject({ ...directory, headers: { origin, cookie: member, "x-refref-user": ownerId } })).statusCode).toBe(403);

  const projectId = target.id;
  const secret = await call(owner, "projectSecrets.get", projectId);
  expect(secret.json()).toEqual({ clientId: target.clientId, clientSecret: target.clientSecret });
  expect((await call(admin, "projectSecrets.get", projectId)).json()).toEqual(secret.json());
  for (const operation of ["projectSecrets.get", "projectSecrets.rotate"] as const)
    expect((await call(member, operation, projectId)).statusCode).toBe(403);
  const touch = { id: "selected-touch", projectId, occurredAt: new Date() };
  const token = await signHandoff(secret.json().clientSecret, touch);
  const verify = (id: string) => app.db.transaction(tx => verifyHandoff(tx, id, token));
  expect(await verify(projectId)).toMatchObject({ sub: touch.id });
  for (const other of [first.id, target.sandbox.id]) await expect(verify(other)).rejects.toMatchObject({ code: "invalid" });

  await app.db.insert(p.projectPolicy).values(ids.map(projectId => ({ projectId, ingress: "partner" as const, customerKind: "individual" as const })));
  const seed = async (id: string, programs: string[], people: number) => {
    await app.db.insert(schema.participant).values(Array.from({ length: people }, (_, i) => ({
      projectId: id, id: `${id}-${i}`, kind: "individual" as const, externalId: `person-${i}`,
      provenance: { principal: "system:seed" as const, operation: "tenant-world" },
    })));
    await app.db.insert(p.program).values(programs.map((program, i) => ({
      projectId: id, id: program, name: program, templateId: i ? "double-sided" : "single-sided",
      mode: "classic" as const, status: "active",
    })));
    await app.db.insert(p.referral).values(programs.map((programId, i) => ({
      id: `ref-${programId}`, projectId: id, programId, externalId: `buyer-${i}`, referrerId: `${id}-0`,
    })));
  };
  await seed(first.id, ["legacy"], 1);
  await seed(projectId, ["alpha", "beta"], 3);
  const catalog = async (id: string) => consoleContracts["partner.catalog"].response.parse((await call(member, "partner.catalog", id)).json())
    .map(({ id, referrals }) => ({ id, referrals }));
  const [chosen, original] = await Promise.all([catalog(projectId), catalog(first.id)]);
  expect(chosen).toEqual([{ id: "alpha", referrals: 1 }, { id: "beta", referrals: 1 }]);
  expect(original).toEqual([{ id: "legacy", referrals: 1 }]);
  expect((await call(member, "partner.performance", projectId)).json()).toMatchObject({ participants: 3, referrals: 2 });
  expect((await call(member, "partner.performance", first.id)).json()).toMatchObject({ participants: 1, referrals: 1 });

  for (const operation of ["partner.catalog", "projectSecrets.get"] as const) {
    const route = consoleRequest(operation, { workspaceId, projectId });
    const headers = { origin, cookie: owner };
    expect((await app.inject(route)).statusCode).toBe(401);
    expect((await app.inject({ ...route, headers: { ...headers, "x-refref-user": memberId } })).statusCode).toBe(403);
    const invalidQueries: Record<string, string>[] = [{ scope: "" }, { scope: "null" }, { scope: "{}" }, { scope: JSON.stringify({ organizationId: workspaceId }) },
      { scope: JSON.stringify({ organizationId: workspaceId, productId: projectId }) },
      { scope: JSON.stringify({ userId: ownerId, organizationId: workspaceId, productId: projectId, unexpected: true }) },
      { productId: projectId }, { unexpected: "true" }];
    for (const query of invalidQueries)
      expect((await app.inject({ ...route, headers, query })).statusCode).toBe(400);
    for (const url of [route.url.replace(`/projects/${projectId}`, ""), route.url.replace(`/workspaces/${workspaceId}`, ""),
      route.url.replace(workspaceId, world.workspaceB), route.url.replace(projectId, world.p3.projectId),
      route.url.replace(projectId, "missing-project")]) {
      const denied = await app.inject({ url, headers });
      expect(denied.statusCode).toBe(404);
      expect(denied.body).not.toMatch(/legacy|alpha|beta|clientSecret|referrals/);
    }
  }
  expect((await call(owner, "projectSecrets.rotate", projectId)).statusCode).toBe(200);
  await expect(verify(projectId)).rejects.toMatchObject({ code: "invalid" });
  expect((await call(owner, "projectSecrets.get", first.id)).json().clientSecret).toBe(first.clientSecret);
});
