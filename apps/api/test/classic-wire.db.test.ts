import { partnerOfferContracts } from "@refref/api-contracts/v1";
import { authConfigFromEnv, getAuth } from "@refref/auth";
import { consumeRequestLimit, partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { enrollPartnerReferrer, runTransaction } from "@refref/referral";
import { apiKeyPresetPermissions, apiKeyStatements, partnerKeyStatements, type PartnerGrant } from "@refref/types";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import type { FastifyInstance, InjectOptions } from "fastify";
import { SignJWT } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { connectDatabase, startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, tenantWorldStart, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { createApprovedFixture } from "../../../packages/referral/test/partner-program-fixture.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";
const direct = "classic-api.example.test:4310", partner = "partner.example.test:4310", native = "localhost:3001";
const env = { ...silentProductionEnv, PARTNER_ORIGIN: `https://${partner}`, CLASSIC_API_ORIGIN: `https://${direct}`,
  CLASSIC_REFER_ORIGIN: "https://classic-refer.example.test:4310" };
const timestamp = "2020-03-01T10:00:00Z";
let close: () => Promise<void>, url: string, db: DBType, app: FastifyInstance, world: TenantWorld;
let classic: string, sandbox: string, frozen: string, api: string, otherApi: string;
let owner: { code: string; participantId: string }, foreignCode: string;

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "classic_wire"), { schema });
  url = cluster.url("classic_wire");
  world = await createTenantWorld(db.$client);
  const { p1, p2, p3, users, workspaceA: workspaceId } = world;
  const { projectId, sandboxProjectId, programId } = p1;
  const userId = users.adminA.userId;
  const auth = getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
  app = await buildApp({ env, db });
  await db.update(schema.project).set({ qualifyingEventTypes: ["purchase", "signup", "custom_joined"] })
    .where(eq(schema.project.id, p3.projectId));
  for (const id of [projectId, sandboxProjectId, p2.projectId])
    await db.insert(p.projectPolicy).values({ projectId: id, ingress: "partner", customerKind: "individual" });
  // Reuse a native ID, not its program, rules, or enrollment.
  const single = { templateId: "single-sided", name: "Readers", mode: "classic" as const, status: "active",
    startDate: tenantWorldStart, config: { schemaVersion: 1, actions: [], privateNote: "internal",
      widgetConfig: { title: "Invite", custom: { variant: 7 }, referralLink: "https://old.example.test/r/personal" } } };
  await db.insert(p.program).values([{ ...single, id: programId, projectId },
    { ...single, id: "sandbox-program", projectId: sandboxProjectId }]);
  await db.insert(p.rule).values({ projectId, programId, id: "signup-fixed", name: "Signup", origin: "custom",
    isActive: true, priority: 1, type: "legacy_bonus", config: { schemaVersion: 1, trigger: { event: "signup" },
      participantType: "referrer", reward: { type: "cash", unit: "fixed", amount: 3, currency: "USD" } } });
  const enroll = (projectId: string, programId: string) => Effect.runPromise(enrollPartnerReferrer(
    { kind: "user", id: userId, workspaceId }, { projectId, programId, ownerUserId: users.memberA.userId,
      externalOwnershipVerified: true, evidence: "Independent ownership check" }).pipe(Effect.provideService(Database, db)));
  owner = await enroll(projectId, programId);
  foreignCode = (await enroll(sandboxProjectId, "sandbox-program")).code;
  const frozenId = await createApprovedFixture(db, workspaceId, p2.projectId, userId, true);
  const issue = async (projectId: string, environment: PartnerGrant["environment"], programId: string | null,
    actions: PartnerGrant["actions"]) => (await auth.api.createApiKey({ body: {
      name: "Merchant", configId: environment, userId, organizationId: workspaceId,
      ...partnerKeyStatements({ workspaceId, projectId, environment, programId, actions }, userId),
    } })).key;
  classic = await issue(projectId, "live", null, ["classic"]);
  sandbox = await issue(sandboxProjectId, "sandbox", null, ["classic"]);
  frozen = await issue(p2.projectId, "live", frozenId, ["resolve", "purchase"]);
  const nativeKey = async (user: typeof users.ownerA) => (await auth.api.createApiKey({ body: {
    name: "Native", configId: "live", userId: user.userId, organizationId: user.workspaceId,
    permissions: apiKeyStatements(apiKeyPresetPermissions.full_access),
  } })).key;
  api = await nativeKey(users.ownerA);
  otherApi = await nativeKey(users.ownerB);
}, 60_000);

afterAll(async () => {
  try { await app?.close(); } finally { await close?.(); }
});

function post(host: string, path: string, key: string, payload: object | string, type = "application/json") {
  return app.inject({ method: "POST", url: `${host === native ? "" : "/tracking"}/v1/${path}`, payload,
    headers: { host, "x-forwarded-host": host === partner ? direct : partner, "content-type": type, "x-api-key": key } });
}
const signup = (userId: string, refcode?: string) => ({ timestamp, productId: world.p1.projectId, payload: { userId, refcode } });
const order = (userId: string, orderId: string) => ({ timestamp, productId: world.p1.projectId,
  payload: { userId, orderId, orderAmount: 0.05, productIds: ["item"] } });
const event = async (id: string) => (await db.select().from(p.event).where(eq(p.event.id, id)))[0]!;
const writes = () => Promise.all([db.$count(p.event), db.$count(p.purchase), db.$count(p.referral), db.$count(p.commission),
  db.$count(p.identity), db.$count(schema.participant), db.$count(schema.event), db.$count(schema.programEnrollment)]);

it("wireProfiles: the same program ID resolves only in the authenticated catalog and environment", async () => {
  const { projectId, programId } = world.p1;
  const get = (host: string, key: string, id = programId) => app.inject({ method: "GET",
    url: host === native ? `/v1/programs/${id}?projectId=${projectId}` : `/tracking/v1/programs/${id}`,
    headers: { host, "x-api-key": key } });
  for (const host of [direct, partner]) {
    const result = await get(host, classic);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ success: true, data: { id: programId, productId: projectId, programTemplateId: "single-sided",
      name: "Readers", status: "active", startDate: tenantWorldStart.toISOString(), endDate: null,
      createdAt: expect.any(String), updatedAt: expect.any(String), config: { schemaVersion: 1, actions: [],
        widgetConfig: { title: "Invite", custom: { variant: 7 }, referralLink: "" } } } });
    for (const hidden of [await get(host, sandbox), await get(host, classic, "sandbox-program"), await get(host, classic, "missing")]) {
      expect(hidden.statusCode).toBe(404);
      expect(hidden.json()).toEqual({ error: "Not Found", message: "Program not found" });
    }
    for (const key of [api, frozen]) {
      const denied = await get(host, key);
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toEqual({ error: "Forbidden", message: expect.any(String) });
    }
  }
  const result = await get(native, api);
  expect(result.statusCode).toBe(200);
  expect(result.json().data.program).toMatchObject({ id: programId, name: "Program P1" });
  for (const key of [classic, frozen]) {
    const denied = await get(native, key);
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ error: { code: "FORBIDDEN", message: expect.any(String), requestId: expect.any(String) } });
  }
});

it("wireProfiles: direct parser failures, foreign scopes and widget preflights leave no business state", async () => {
  const before = await writes();
  const unauth = await app.inject({ method: "POST", url: "/tracking/v1/track/signup", payload: "{",
    headers: { host: direct, "content-type": "application/json" } });
  expect(unauth.statusCode).toBe(401);
  expect(unauth.json()).toEqual({ error: "Unauthorized", message: "API key required. Provide X-Api-Key header." });
  const wrongType = await post(direct, "track/signup", classic, "{", "text/plain");
  expect(wrongType.statusCode).toBe(415);
  expect(wrongType.json()).toEqual({ success: false, message: "JSON content type required" });
  const large = await post(direct, "track/purchase", classic, "x".repeat(256 * 1024 + 1));
  expect(large.statusCode).toBe(413);
  expect(large.json()).toEqual({ success: false, message: "Invalid request body." });
  expect((await post(direct, "referrals/resolve", frozen, "{")).statusCode).toBe(404);
  for (const host of [direct, partner]) {
    const origin = "https://shop.example.test";
    const preflight = await app.inject({ method: "OPTIONS", url: "/tracking/v1/widget/init", headers: { host, origin,
      "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
    expect(preflight.headers["access-control-allow-methods"]).toContain("POST");
    expect(preflight.headers["access-control-allow-headers"]).toContain("authorization");
    expect(preflight.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(preflight.headers["set-cookie"]).toBeUndefined();
    for (const body of [signup("foreign", foreignCode), { ...signup("wrong-program", owner.code), programId: "sandbox-program" },
      { ...signup("wrong-scope"), productId: world.p1.sandboxProjectId }]) {
      const response = await post(host, "track/signup", classic, body);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ success: false, message: expect.any(String),
        ...(host === partner && { statusCode: 403, code: "FORBIDDEN" }) });
    }
    for (const bad of [order("buyer", "o".repeat(201)), { ...order("buyer", "shadow"), projectId: world.p2.projectId },
      { ...order("buyer", "mixed"), customer: {} }, order("  ", "blank")]) {
      const response = await post(host, "track/purchase", classic, bad);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual(host === direct ? { success: false, message: "Invalid request body." } :
        { success: false, message: "Invalid request body", code: "INVALID_REQUEST", statusCode: 400 });
    }
  }
  expect(await writes()).toEqual(before);
});

it("wireProfiles: V1 preserves opaque identifiers, buyer contact and major units without borrowing a foreign referral", async () => {
  const userId = "buyer", name = "Мария Петрова", email = "buyer@example.test";
  const foreign = await post(partner, "track/signup", sandbox, { ...signup(userId, foreignCode), productId: world.p1.sandboxProjectId });
  expect(foreign.statusCode).toBe(200);
  const foreignEvent = await event(foreign.json().eventId);
  expect(foreignEvent.referralId).toEqual(expect.any(String));
  const joined = await post(direct, "track/signup", classic, { ...signup(userId), extra: true, payload: { userId, name, email, note: "extra" } });
  expect(joined.statusCode).toBe(200);
  const buyer = await event(joined.json().eventId);
  expect(buyer.participantId).not.toBe(foreignEvent.participantId);
  expect(await db.select().from(schema.participant).where(eq(schema.participant.id, buyer.participantId!)))
    .toMatchObject([{ projectId: world.p1.projectId, externalId: userId, name, email }]);
  const opaque = ` ID:/Case ${"я".repeat(502)}`;
  const long = await post(direct, "track/signup", classic, signup(opaque));
  expect(long.statusCode).toBe(200);
  expect(await db.$count(schema.participant, eq(schema.participant.externalId, opaque))).toBe(1);
  const body = order(userId, "o".repeat(200));
  const paid = await post(direct, "track/purchase", classic, body);
  expect(paid.statusCode).toBe(200);
  const stored = await event(paid.json().eventId);
  expect(paid.json()).toEqual({ success: true, message: "Purchase tracked successfully.", eventId: stored.id });
  expect(stored).toMatchObject({ participantId: buyer.participantId, referralId: null, programId: null,
    metadata: { orderAmount: 0.05, productIds: ["item"], customData: { userId, currency: "USD" } } });
  const replay = await post(partner, "track/purchase", classic, { ...body, payload: { ...body.payload, currency: "USD" } });
  expect(replay.json()).toEqual(paid.json());
  const before = await writes();
  for (const host of [partner, direct]) {
    const conflict = await post(host, "track/purchase", classic, { ...body, payload: { ...body.payload, productIds: ["different"] } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ success: false, message: "Conflicting purchase facts",
      ...(host === partner && { code: "PURCHASE_CONFLICT", statusCode: 409 }) });
  }
  expect(await event(stored.id)).toEqual(stored);
  expect(await writes()).toEqual(before);
});

it("wireProfiles: only native plural intake accepts custom_joined, once per sourceEventId", async () => {
  const { projectId } = world.p3;
  const body = { projectId, type: "custom_joined", sourceEventId: "joined-1", occurredAt: "2024-06-01T00:00:00.000Z",
    participant: { kind: "individual", externalId: "custom-buyer" } };
  const before = await writes();
  for (const host of [native, partner, direct]) {
    const key = host === native ? otherApi : classic;
    expect((await post(host, "track/event", key, body)).statusCode).toBe(404);
    expect((await post(host, host === native ? "track/signup" : "track/events", key, body)).statusCode).toBe(404);
  }
  expect(await writes()).toEqual(before);
  const first = await post(native, "track/events", otherApi, body);
  expect(first.statusCode).toBe(200);
  const retry = await post(native, "track/events", otherApi, body);
  expect(retry.statusCode).toBe(200);
  expect(retry.json().eventId).toBe(first.json().eventId);
  expect((await post(native, "track/events", otherApi, { ...body, type: "signup" })).statusCode).toBe(409);
  expect((await post(native, "track/purchase", otherApi, order("custom-buyer", "u-old"))).statusCode).toBe(404);
  expect(await db.select().from(schema.event).where(eq(schema.event.sourceEventId, body.sourceEventId)))
    .toMatchObject([{ id: first.json().eventId, type: body.type, projectId }]);
});

it("noImplicitProgram: only partner infers reward eligibility from a code; direct needs an explicit program", async () => {
  const { programId } = world.p1;
  const enrollments = await db.$count(schema.programEnrollment);
  for (const [host, id, code, explicit, eligible] of [
    [direct, "implicit-b", owner.code, false, false], [partner, "implicit-f", owner.code, false, true],
    [direct, "explicit-b", owner.code, true, true], [direct, "no-code", undefined, false, false],
  ] as const) {
    const response = await post(host, "track/signup", classic, { ...signup(id, code), ...(explicit && { programId }) });
    expect(response.statusCode).toBe(200);
    const row = await event(response.json().eventId);
    expect(response.json()).toEqual({ success: true, message: "Signup tracked successfully.", eventId: row.id });
    expect(row.programId).toBe(eligible ? programId : null);
    const referrals = await db.select().from(p.referral).where(eq(p.referral.externalId, id));
    if (code) expect(referrals).toMatchObject([{ id: row.referralId, programId, referrerId: owner.participantId }]);
    else {
      expect(row.referralId).toBeNull();
      expect(referrals).toEqual([]);
    }
    expect(await db.select().from(p.commission).where(eq(p.commission.eventId, row.id))).toMatchObject(eligible ?
      [{ ruleId: "signup-fixed", participantId: owner.participantId, amountMinor: 300n, currency: "USD" }] : []);
    if (code && !explicit) {
      const paid = await post(host, "track/purchase", classic, order(id, `unscoped-${id}`));
      expect(paid.statusCode).toBe(200);
      expect(await event(paid.json().eventId)).toMatchObject({ referralId: row.referralId, programId: null });
    }
  }
  expect(await db.$count(schema.programEnrollment)).toBe(enrollments);
});

async function dbClock() {
  const [row] = await db.execute<{ ms: string }>(sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::text AS ms`);
  return Number(row!.ms);
}

it("receiptTime: V1 uses database receipt time even before program start; native preserves paidAt", async () => {
  const { programId } = world.p1;
  for (const host of [direct, partner]) {
    const user = `receipt-${host}`;
    const joined = { ...signup(user, owner.code), programId };
    const sale = { ...order(user, user), programId };
    const before = await writes();
    for (const [kind, input] of [["signup", joined], ["purchase", sale]] as const) {
      const bad = await post(host, `track/${kind}`, classic, { ...input, timestamp: "not-a-date" });
      expect(bad.statusCode).toBe(400);
    }
    expect(await writes()).toEqual(before);
    const start = await dbClock();
    const first = await post(host, "track/signup", classic, joined);
    const paid = await post(host, "track/purchase", classic, sale);
    const finish = await dbClock();
    expect([first.statusCode, paid.statusCode]).toEqual([200, 200]);
    const repeat = await post(host, "track/purchase", classic, { ...sale, timestamp: "2025-03-01T00:00:00Z" });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().eventId).toBe(paid.json().eventId);
    for (const response of [first, paid]) {
      const row = await event(response.json().eventId);
      expect(row.ruleSnapshot).toMatchObject({ inputTimestamp: timestamp });
      for (const date of [row.createdAt, row.occurredAt!]) {
        expect(date.getTime()).toBeGreaterThanOrEqual(start);
        expect(date.getTime()).toBeLessThanOrEqual(finish);
      }
    }
  }
  const paidAt = "2024-09-10T12:13:14.123Z";
  const result = await post(native, "track/events", otherApi, { projectId: world.p3.projectId, type: "purchase",
    participant: { kind: "individual", externalId: "native-buyer" }, purchase: { resourceType: "order",
      externalResourceId: "native-paid", paidAt, currency: "USD", currencyExponent: 2, paidAmountMinor: "5",
      taxMinor: "0", commissionableAmountMinor: "5" } });
  expect(result.statusCode).toBe(200);
  const [row] = await db.select().from(schema.event).where(eq(schema.event.id, result.json().eventId));
  expect(row!.occurredAt.toISOString()).toBe(paidAt);
});

const jsonSchema = z.record(z.string(), z.unknown());
const response = z.object({ $ref: z.string().optional(), content: z.record(z.string(), z.object({ schema: jsonSchema })).optional() });
const operation = z.object({ security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
  requestBody: z.object({ required: z.boolean() }).optional(), responses: z.record(z.string(), response) });
const document = z.object({ servers: z.array(z.object({ url: z.string() })),
  paths: z.record(z.string(), z.record(z.string(), operation)), components: z.object({
    schemas: z.record(z.string(), jsonSchema), responses: z.record(z.string(), response).optional(),
  }) });

it.each([direct, partner, native])("openapiByOrigin: %s serves reachable methods, credentials, bodies and responses", async host => {
  const docPath = host === native ? "/openapi" : "/tracking/openapi";
  const yaml = await app.inject({ method: "GET", url: docPath, headers: { host, "x-forwarded-host": host === partner ? direct : partner } });
  expect(yaml.statusCode).toBe(200);
  expect(yaml.headers["content-type"]).toContain("text/yaml");
  const { servers, paths, components } = document.parse(parse(yaml.body));
  const base = new URL(servers[0]!.url, `https://${host}`);
  expect(base.host).toBe(host);
  expect(base.pathname).toBe(host === partner ? "/tracking" : "/");
  if (host === native) {
    expect(paths["/v1/track/signup"]).toBeUndefined();
    expect(paths["/v1/track/events"]!.post).toBeDefined();
  } else {
    const extra = host === partner ? ["/v1/referrals/resolve", "/v1/landing-context", "/v1/offer/adjust",
      ...Object.keys(partnerOfferContracts).map(op => `/v1/offer/${op}`)] : [];
    expect(Object.keys(paths).sort()).toEqual(["/", "/health", "/openapi", "/v1/programs/{id}", "/v1/widget/init",
      "/v1/track/signup", "/v1/track/purchase", ...extra].sort());
  }
  for (const [path, methods] of Object.entries(paths)) {
    const probe = path === "/" || path === "/health";
    const widget = path.startsWith("/v1/widget/");
    const free = probe || path === "/openapi" || path === "/v1/capture";
    if (host !== native) expect(Object.keys(methods)).toEqual([free || path.startsWith("/v1/programs/") ? "get" : "post"]);
    for (const [verb, op] of Object.entries(methods)) {
      const method = verb.toUpperCase() as NonNullable<InjectOptions["method"]>;
      const auth = widget ? "WidgetJWT" : host === native ? "WorkspaceApiKey" : "ApiKey";
      expect(op.security ?? [], path).toEqual(free ? [] : [{ [auth]: [] }]);
      const hasBody = method !== "GET" && method !== "DELETE" && !(widget && host === native);
      expect(op.requestBody?.required, path).toBe(hasBody ? true : undefined);
      const resolved = new URL(path.slice(1).replace(/\{\w+\}/g, world.p1.programId), `${base.href.replace(/\/$/, "")}/`);
      // Match the gateway's two rewrites. The native server sees neither the
      // partner probe prefix nor a direct business request without /tracking.
      const url = probe ? path : host === direct ? `/tracking${resolved.pathname}` : resolved.pathname;
      const request = { method, url, headers: { host }, ...(hasBody && { payload: {} }) };
      const actual = await app.inject(request);
      const status = path === "/v1/capture" ? 400 : free ? 200 : 401;
      expect(actual.statusCode, `${method} ${resolved}`).toBe(status);
      const validate = (code: number, body: unknown) => {
        const documented = op.responses[code]!;
        const res = documented.$ref ? components.responses![documented.$ref.split("/").at(-1)!]! : documented;
        const schema = res.content!["application/json"]!.schema;
        const target = typeof schema.$ref === "string" ? components.schemas[schema.$ref.split("/").at(-1)!]! : schema;
        expect(z.fromJSONSchema(target).safeParse(body).success, `${method} ${resolved}: ${code}`).toBe(true);
      };
      if (path === "/openapi") {
        expect(op.responses[200]!.content!["text/yaml"]!.schema).toEqual({ type: "string" });
        expect(actual.body).toBe(yaml.body);
      } else validate(status, actual.json());
      if (host === native && path === "/v1/programs/{programId}" && method === "GET") {
        const accepted = await app.inject({ method, url: `${url}?projectId=${world.p1.projectId}`, headers: { host, "x-api-key": api } });
        expect(accepted.statusCode).toBe(200);
        validate(200, accepted.json());
      }
      if (host !== native && (path === "/v1/programs/{id}" || path.startsWith("/v1/track/"))) {
        const payload = path.endsWith("signup") ? signup(`docs-${host}`) : order(world.p1.refereeExternalId, `docs-${host}`);
        const accepted = await app.inject({ method, url, headers: { host, "x-api-key": classic }, ...(hasBody && { payload }) });
        expect(accepted.statusCode).toBe(200);
        validate(200, accepted.json());
        if (hasBody) {
          const invalid = await app.inject({ ...request, headers: { host, "x-api-key": classic } });
          expect(invalid.statusCode).toBe(400);
          validate(400, invalid.json());
        }
      }
    }
  }
});

it("openapiByOrigin: a disconnected database exposes only the public 503 check", async () => {
  const client = connectDatabase(url);
  const disconnected = await buildApp({ env, db: drizzle(client, { schema }) });
  try {
    await disconnected.ready();
    await client.end();
    for (const host of [direct, partner, native]) {
      const response = await disconnected.inject({ method: "GET", url: "/health", headers: { host } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ service: "refref-api", ok: false, checks: { api: { ok: true }, database: { ok: false } } });
    }
  } finally {
    await disconnected.close();
    await client.end({ timeout: 1 });
  }
});

it.each([direct, partner])("wireProfiles: %s refuses missing, invalid and swapped credentials before parsing or enrollment", async host => {
  const { projectId: productId, programId, clientSecret } = world.p1;
  const before = await writes();
  const missing = await app.inject({ method: "POST", url: "/tracking/v1/widget/init", headers: { host }, payload: { productId } });
  const jwt = await new SignJWT({ productId, sub: "server-cannot-enroll" }).setProtectedHeader({ alg: "HS256" })
    .setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(clientSecret));
  const widget = (credentials: Record<string, string>) => app.inject({ method: "POST", url: "/tracking/v1/widget/init",
    headers: { host, ...credentials }, payload: { productId, refcode: owner.code } });
  for (const response of [missing, await widget({ "x-api-key": classic }), await widget({ authorization: "Bearer invalid" })]) {
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: "Unauthorized" });
  }
  expect(missing.json().message).toContain("authorization header");
  const body = signup("no-credential", owner.code);
  for (const response of [await app.inject({ url: "/tracking/v1/programs/" + programId, headers: { host } }),
    ...await Promise.all([{}, { authorization: "Bearer " + jwt }].map(headers => app.inject({
      method: "POST", url: "/tracking/v1/track/signup", headers: { host, ...headers }, payload: body,
    })))]) {
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "Unauthorized", message: "API key required. Provide X-Api-Key header." });
  }
  for (const path of ["track/signup", "track/purchase", ...(host === partner ? ["referrals/resolve"] : [])]) {
    for (const payload of ["{", {}, body]) {
      const denied = await post(host, path, "invalid-private-credential", payload);
      expect(denied.statusCode).toBe(401);
      expect(denied.json()).toEqual({ error: "Unauthorized", message: "Invalid API key" });
    }
  }
  expect(await writes()).toEqual(before);
});

it("the direct signup links contact and owner to a single referral reused by the major order", async () => {
  const { projectId: productId, programId } = world.p1;
  const userId = "referral-customer", name = "New User", email = "newuser@example.test";
  await db.insert(p.rule).values({ id: "purchase-percent", projectId: productId, programId, name: "Order credit",
    origin: "custom", priority: 1, type: "legacy_bonus", isActive: true, config: { schemaVersion: 1,
      trigger: { event: "purchase" }, participantType: "referrer",
      reward: { type: "cash", unit: "percent", amount: 100, currency: "USD" } } });
  const foreign = await post(partner, "track/signup", sandbox, { ...signup(userId, foreignCode), productId: world.p1.sandboxProjectId });
  expect(foreign.statusCode).toBe(200);
  const foreignEvent = await event(foreign.json().eventId);
  expect(foreignEvent.referralId).toEqual(expect.any(String));
  const joined = await post(direct, "track/signup", classic, { timestamp, productId, programId,
    payload: { userId, name, email, refcode: owner.code } });
  expect(joined.statusCode).toBe(200);
  const buyer = await event(joined.json().eventId);
  expect(await db.select().from(schema.participant).where(eq(schema.participant.id, buyer.participantId!)))
    .toMatchObject([{ externalId: userId, name, email }]);
  const orderId = "order_789", productIds = ["prod_1", "prod_2"];
  const payload = { userId, orderId, productIds, currency: "USD", orderAmount: 150.5 };
  const before = await writes();
  const negative = await post(direct, "track/purchase", classic, { timestamp, productId, programId,
    payload: { ...payload, orderAmount: -50 } });
  expect(negative.statusCode).toBe(400);
  expect(await writes()).toEqual(before);
  const accepted = await post(direct, "track/purchase", classic, { timestamp, productId, programId, payload });
  expect(accepted.statusCode).toBe(200);
  const sale = await event(accepted.json().eventId);
  expect(sale).toMatchObject({ participantId: buyer.participantId, referralId: buyer.referralId, programId, businessKey: orderId,
    metadata: { orderAmount: 150.5, orderId, productIds, customData: { currency: "USD", userId } } });
  const referrals = await db.select().from(p.referral).where(eq(p.referral.externalId, userId));
  expect(referrals).toHaveLength(2);
  expect(referrals).toContainEqual(expect.objectContaining({ id: foreignEvent.referralId, projectId: world.p1.sandboxProjectId }));
  expect(referrals).toContainEqual(expect.objectContaining({ id: buyer.referralId, projectId: productId,
    referrerId: owner.participantId, appliedCode: owner.code, programId, name, email }));
  expect(await db.select().from(p.commission).where(eq(p.commission.eventId, sale.id)))
    .toMatchObject([{ participantId: owner.participantId, currency: "USD", amountMinor: 15050n }]);
});

it("classic writes reject foreign products and programs even without a referral code", async () => {
  const { projectId: productId } = world.p1;
  const before = await writes();
  for (const host of [direct, partner]) {
    for (const product of [productId, world.p1.sandboxProjectId]) {
      const scope = { productId: product, programId: "sandbox-program" };
      expect((await post(host, "track/signup", classic, { ...signup("foreign-scope"), ...scope })).statusCode).toBe(403);
      expect((await post(host, "track/purchase", classic, { ...order("foreign-scope", "invalid"), ...scope })).statusCode).toBe(403);
    }
  }
  expect(await writes()).toEqual(before);
});

it("rolls back a PostgreSQL deadlock victim before retrying the complete pair of counters", async () => {
  const left = "deadlock:left", right = "deadlock:right";
  const a = Promise.withResolvers<void>(), b = Promise.withResolvers<void>();
  let attempts = 0;
  const claim = (first: string, last: string, ready: typeof a, other: typeof a) => runTransaction(db, async tx => {
    attempts++;
    await consumeRequestLimit(tx, first, 60_000);
    ready.resolve();
    await other.promise;
    await consumeRequestLimit(tx, last, 60_000);
  });
  await Promise.all([claim(left, right, a, b), claim(right, left, b, a)]);
  expect(attempts).toBe(3);
  for (const key of [left, right])
    expect(await db.select().from(schema.requestLimit).where(eq(schema.requestLimit.key, key))).toMatchObject([{ count: 2 }]);
}, 15_000);
