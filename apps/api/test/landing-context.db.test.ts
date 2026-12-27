import { authConfigFromEnv, getAuth } from "@refref/auth";
import { partnerSchema as p, schema } from "@refref/coredb";
import { partnerKeyStatements, type PartnerGrant } from "@refref/types";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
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
      await db.insert(p.projectPolicy).values({ projectId: foreign.projectId, ingress: "partner", customerKind: "individual" });
      await db.insert(p.program).values({ projectId: foreign.projectId, id: foreign.programId, mode: "classic",
        status: "active", templateId: "single-sided", name: "Other", config: { brandConfig: { landingPageUrl: foreign.landingPageUrl } } });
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
    } finally { await app.close(); }
  } finally { await cluster.close(); }
}, 60_000);
