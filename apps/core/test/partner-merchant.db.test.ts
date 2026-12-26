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

const origin = "http://app.test";
let cluster: Awaited<ReturnType<typeof startPostgres>>;
let world: TenantWorld;
let app: FastifyInstance;
let owner: string, member: string;

async function login(role: "owner" | "member") {
  const session = await signUpVerified(app, {
    headers: { origin },
    payload: { email: `${role}@onboarding.test`, password: "synthetic-test-password", name: role },
  });
  expect(session.statusCode).toBe(200);
  const { user } = session.json<{ user: { id: string } }>();
  await app.db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceA, userId: user.id, role });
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
