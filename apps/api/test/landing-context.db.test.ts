import { createRequire } from "node:module";
import type { FastifyInstance } from "fastify";
import { SignJWT } from "jose";
import { authConfigFromEnv, getAuth } from "@refref/auth";
import { partnerSchema as p, schema } from "@refref/coredb";
import { partnerKeyStatements, type PartnerGrant } from "@refref/types";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp as buildRefer } from "../../refer/src/app.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";

it("noIdentityInLocation: context is recipient-bound, default-deny and separate from commission acceptance", async () => {
  const cluster = await startPostgres();
  try {
    const db = drizzle(await migratedDatabase(cluster, "landing_context"), { schema });
    const world = await createTenantWorld(db.$client);
    const { workspaceId, projectId, programId, landingPageUrl, referrerParticipantId: participantId } = world.p1;
    await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
    await db.insert(p.program).values({ projectId, id: programId, status: "active", name: "Readers", templateId: "single-sided",
      mode: "classic", config: { brandConfig: { landingPageUrl } } });
    await db.insert(p.code).values({ projectId, programId, participantId, code: "alpha", id: "reader", isActive: true });
    await db.update(schema.participant).set({ name: "Alias", email: "alias@merchant.test" }).where(eq(schema.participant.id, participantId));
    const host = "partner.example.test:4310", env = { ...silentProductionEnv, PARTNER_ORIGIN: `https://${host}` };
    const auth = getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
    const app = await buildApp({ env, db });
    const lines = captureLogs(app);
    try {
      const origin = "https://shop.example.test";
      const preflight = (url: string) => app.inject({ method: "OPTIONS", url, headers: {
        origin, host, "access-control-request-method": "POST", "access-control-request-headers": "x-api-key,content-type",
      } });
      for (const suffix of ["", "?test=1"]) {
        const blocked = await preflight("/tracking/v1/landing-context" + suffix);
        expect(blocked.statusCode).toBe(403);
        expect(blocked.headers["access-control-allow-origin"]).toBeUndefined();
      }
      expect((await preflight("/v1/capture")).headers["access-control-allow-origin"]).toBe(origin);
      const actor = world.users.adminA.userId;
      const issue = (actions: PartnerGrant["actions"]) => auth.api.createApiKey({ body: {
        name: "Store", configId: "live", userId: actor, organizationId: workspaceId,
        ...partnerKeyStatements({ workspaceId, projectId, programId, environment: "live", actions }, actor),
      } });
      const store = await issue(["landing:read"]);
      const request = (key = store.key, extra: object = {}) => app.inject({ method: "POST", url: "/tracking/v1/landing-context",
        headers: { host, "x-api-key": key }, payload: { programId, code: "alpha", ...extra } });
      const denied = await request();
      expect(denied.statusCode).toBe(403);
      expect((await request(undefined, { code: "unknown" })).body).toEqual(denied.body);
      expect((await request(undefined, { programId: "unknown" })).body).toEqual(denied.body);
      expect((await request((await issue(["resolve"])).key)).statusCode).toBe(403);
      expect((await request(undefined, { recipient: store.id })).statusCode).toBe(400);
      const consent = { projectId, programId, participantId, recipient: store.id, destinationOrigin: new URL(landingPageUrl).origin,
        validUntil: new Date(Date.now() + 60_000), proofRef: "store-consent", displayName: true };
      await db.insert(p.landingGrant).values(consent);
      expect((await app.inject({ method: "POST", url: "/tracking/v1/landing-context", headers: {
        host, origin: "https://untrusted.test", "x-api-key": store.key }, payload: { programId, code: "alpha" },
      })).statusCode).toBe(403);
      const jwt = await new SignJWT({ productId: projectId, sub: world.p1.referrerExternalId })
        .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("5m")
        .sign(new TextEncoder().encode(world.p1.clientSecret));
      for (const extra of [{}, { authorization: "Bearer " + jwt }]) {
        const rejected = await app.inject({ method: "POST", url: "/tracking/v1/landing-context", headers: { host, ...extra },
          payload: { programId, code: "alpha" } });
        expect(rejected.statusCode).toBe(401);
        expect(rejected.body).not.toMatch(/Alias|alias@|participantId/);
      }
      const foreign = world.p2;
      await db.insert(p.projectPolicy).values({ projectId: foreign.projectId, ingress: "partner", customerKind: "individual" });
      await db.insert(p.program).values({ projectId: foreign.projectId, id: foreign.programId, mode: "classic",
        status: "active", templateId: "single-sided", name: "Other", config: { brandConfig: { landingPageUrl: foreign.landingPageUrl } } });
      const other = await auth.api.createApiKey({ body: { name: "Other store", configId: "live", userId: actor,
        organizationId: workspaceId, ...partnerKeyStatements({ workspaceId, projectId: foreign.projectId,
          programId: foreign.programId, environment: "live", actions: ["landing:read"] }, actor) } });
      expect((await request(other.key)).statusCode).toBe(403);
      const allowed = await request();
      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers["cache-control"]).toContain("no-store");
      expect(allowed.json()).toEqual({ participantId, displayName: "Alias" });
      expect((await request((await issue(["landing:read"])).key)).body).toEqual(denied.body);
      const target = eq(p.landingGrant.recipient, store.id);
      await db.update(p.landingGrant).set({ emailProofRef: "separate-contact-permission" }).where(target);
      expect((await request()).json()).toEqual({ participantId, displayName: "Alias", email: "alias@merchant.test" });
      for (const change of [{ destinationOrigin: "https://different.test" }, { validUntil: new Date(0) }, { revokedAt: new Date() }]) {
        await db.update(p.landingGrant).set({ ...consent, ...change }).where(target);
        expect((await request()).body).toEqual(denied.body);
      }
      expect(lines.join("")).toContain("/tracking/v1/landing-context");
      for (const secret of [participantId, "Alias", "alias@merchant.test", store.key, jwt])
        expect(lines.join("").includes(secret)).toBe(false);
    } finally { await app.close(); }
  } finally { await cluster.close(); }
}, 60_000);

it("short links and same-slug vanity links preserve only each merchant's ordered campaign and opaque code", async () => {
  const cluster = await startPostgres();
  try {
    const db = drizzle(await migratedDatabase(cluster, "public_links"), { schema });
    const { p1, p2 } = await createTenantWorld(db.$client);
    const host = "partner.example.test:4310", env = { ...silentProductionEnv, PARTNER_ORIGIN: "https://" + host };
    const refer = await buildRefer({ env, db });
    try {
      const name = "John O'Brien & Co.", email = "john+0@example.com";
      const stores = [
        [p1, "summercode", "https://shop.example/offer?campaign=summer&tag=one&tag=two#checkout"],
        [p2, "wintercode", "https://other.example/join?campaign=winter#signup"],
      ] as const;
      for (const [{ projectId, programId, key: productSlug, referrerParticipantId: participantId }, code, destination] of stores) {
        await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual",
          landingOrigins: [new URL(destination).origin] });
        await db.insert(p.program).values({ id: programId, projectId, templateId: "single-sided", name: "Store", mode: "classic",
          status: "active", config: { brandConfig: { landingPageUrl: destination } } });
        await db.update(schema.participant).set(code === "summercode" ? { name, email } : { name: null, email: null })
          .where(eq(schema.participant.id, participantId));
        await db.insert(p.code).values({ id: code, projectId, programId, participantId, code });
        await db.insert(p.link).values({ id: code, projectId, codeId: code, productSlug, slug: "shared-vanity", destination });
      }
      const oldProduct = "A".repeat(128), vanity = "b".repeat(128);
      await db.insert(p.link).values({ id: "long-slug", projectId: p1.projectId, codeId: "summercode",
        productSlug: oldProduct, slug: vanity, destination: stores[0][2] });
      const get = (path: string) => refer.inject({ url: "/r/" + path + "?to=https://else.test&refcode=shadow", headers: { host } });
      const before = await db.$count(schema.touch);
      for (const [path, expected] of [
        ["SUMMERCODE", "https://shop.example/offer?campaign=summer&tag=one&tag=two&refcode=summercode#checkout"],
        ["p1/SHARED-VANITY", "https://shop.example/offer?campaign=summer&tag=one&tag=two&refcode=summercode#checkout"],
        [`${oldProduct}/${vanity.toUpperCase()}`, "https://shop.example/offer?campaign=summer&tag=one&tag=two&refcode=summercode#checkout"],
        ["p2/SHARED-VANITY", "https://other.example/join?campaign=winter&refcode=wintercode#signup"],
        ["WiNtErCoDe", "https://other.example/join?campaign=winter&refcode=wintercode#signup"],
      ] as const) {
        const start = performance.now();
        const response = await get(path);
        expect(performance.now() - start).toBeLessThan(1_000);
        expect(response.statusCode).toBe(307);
        expect(response.headers.location).toBe(expected);
        expect(response.headers["referrer-policy"]).toBe("no-referrer");
        expect(response.headers["cache-control"]).toBe("no-store");
        const decoded = decodeURIComponent(response.headers.location!);
        for (const value of [name, email, p1.referrerParticipantId, p2.referrerParticipantId]) {
          expect(decoded).not.toContain(value);
          expect(decoded).not.toContain(Buffer.from(value).toString("base64"));
        }
      }
      const orphan = { id: "orphan", projectId: p1.projectId, programId: p1.programId, code: "orphan", participantId: "missing" };
      await expect(db.insert(p.code).values(orphan)).rejects.toMatchObject({ cause: { code: "23503" } });
      await db.update(p.program).set({ config: {}, revision: sql`${p.program.revision}+1` }).where(eq(p.program.id, p1.programId));
      for (const path of ["unknown", "orphan", "missing/shared-vanity", "p1/missing", "p2/summercode", "summercode"]) {
        const denied = await get(path);
        expect(denied.statusCode).toBe(404);
        expect(denied.headers.location).toBeUndefined();
        expect(denied.body).not.toMatch(/else\.test|john|participant|SQL|stack/i);
      }
      expect(await db.$count(schema.touch)).toBe(before);
    } finally { await refer.close(); }
  } finally { await cluster.close(); }
}, 60_000);

// Replace only Pino's output stream. Both app loggers keep their production
// serializers, hooks, levels and child request metadata.
function captureLogs(...servers: FastifyInstance[]) {
  const require = createRequire(import.meta.url);
  const { symbols } = createRequire(require.resolve("fastify"))("pino") as { symbols: { streamSym: symbol } };
  const lines: string[] = [];
  for (const server of servers) {
    Object.assign(server.log, { [symbols.streamSym]: { write(line: string) { lines.push(line); } } });
    server.log.level = "trace";
  }
  return lines;
}

it("real API and Refer logs omit private queries and rejected signup fields but retain the diagnostic category", async () => {
  const cluster = await startPostgres();
  try {
    const db = drizzle(await migratedDatabase(cluster, "request_logs"), { schema });
    const { p1, users } = await createTenantWorld(db.$client);
    const { projectId, workspaceId } = p1;
    await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
    const host = "partner.example.test:4310", env = { ...silentProductionEnv, PARTNER_ORIGIN: "https://" + host };
    const auth = getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
    const userId = users.adminA.userId;
    const { key } = await auth.api.createApiKey({ body: { name: "Store", configId: "live", userId, organizationId: workspaceId,
      ...partnerKeyStatements({ workspaceId, projectId, programId: null, environment: "live", actions: ["classic"] }, userId) } });
    const api = await buildApp({ env, db }), refer = await buildRefer({ env, db });
    try {
      const lines = captureLogs(api, refer);
      for (const [server, url, status] of [[api, "/health?email=private-health", 200],
        [refer, "/r/missing?token=private-redirect", 404], [api, "/missing/path?token=private-path", 404],
        [refer, "/missing/a/b?email=private-nested", 404]] as const) {
        const start = lines.length;
        expect((await server.inject({ url, headers: { host } })).statusCode).toBe(status);
        const res: unknown = expect.objectContaining({ statusCode: status });
        expect(lines.slice(start).map((line): unknown => JSON.parse(line))).toContainEqual(expect.objectContaining({ res }));
      }
      const invalid = await api.inject({ method: "POST", url: "/tracking/v1/track/signup", headers: { host, "x-api-key": key },
        payload: { productId: projectId, timestamp: "2024-01-01T00:00:00Z",
          payload: { userId: "private-user", email: "private-email@example.test", name: "private-name\u0000" } } });
      expect(invalid.statusCode).toBe(400);
      expect(await db.$count(schema.participant, eq(schema.participant.externalId, "private-user"))).toBe(0);
      expect(lines.map((line): unknown => JSON.parse(line))).toContainEqual(expect.objectContaining({ err: { type: "ReferralError", code: "invalid" } }));
      expect(lines.join("")).not.toMatch(/private-|token=|email=|insert into|params:|stack/i);
      expect(lines.join("").includes(key)).toBe(false);
    } finally { await Promise.all([api.close(), refer.close()]); }
  } finally { await cluster.close(); }
}, 60_000);
