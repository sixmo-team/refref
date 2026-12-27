import { Effect } from "effect";
import Fastify, { type FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { z } from "zod";
import jwtAuth from "../src/plugins/jwt-auth.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { createTouch, endEnrollment, rotateProjectSecret, updateProject } from "@refref/referral";
import { defaultWidgetConfig } from "@refref/types";
import { eq, sql } from "drizzle-orm";
import { buildApp as buildRefer } from "../../refer/src/app.js";
import { drizzle } from "drizzle-orm/postgres-js";
import { schema } from "@refref/coredb";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import {
  createTenantWorld,
  migratedDatabase,
  type TenantWorld,
} from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";
import { widgetToken } from "./utils/fixtures.js";

// A rotation of the Project client secret is an immediate cut-over: the
// Widget JWT check reads the secret at each request, so a token that the old
// secret signed is refused at once.

let cluster: Awaited<ReturnType<typeof startPostgres>> | undefined;
let client: Awaited<ReturnType<typeof migratedDatabase>>;
let db: DBType;
let world: TenantWorld;
let app: FastifyInstance | undefined;

beforeAll(async () => {
  cluster = await startPostgres();
  client = await migratedDatabase(cluster, "api_secret_rotation");
  db = drizzle(client, { schema });
  world = await createTenantWorld(client);
  app = await buildApp({ env: silentProductionEnv, db });
}, 60_000);
afterAll(async () => {
  await app?.close();
  await cluster?.close();
}, 15_000);

describe("Project client secret rotation on PostgreSQL", () => {
  it("refuses a Widget token of the old secret and accepts one of the new secret", async () => {
    if (!app) throw new Error("The API did not start.");
    const server = app;
    const { projectId, programId, workspaceId } = world.p1;
    const token = (secret: string) =>
      widgetToken(programId, {
        secret,
        participant: {
          kind: "individual",
          externalId: world.p1.referrerExternalId,
        },
      });
    // A read of the Widget: the Rewards of the participant of the token.
    const rewardsRead = (bearer: string) =>
      server.inject({
        method: "GET",
        url: "/v1/widget/rewards",
        headers: { authorization: `Bearer ${bearer}` },
      });
    const oldToken = await token(world.p1.clientSecret);
    expect((await rewardsRead(oldToken)).statusCode).toBe(200);

    const rotated = await Effect.runPromise(
      rotateProjectSecret(
        { workspaceId, kind: "user", id: world.users.ownerA.userId },
        { projectId },
      ).pipe(Effect.provideService(Database, db)),
    );

    const refused = await rewardsRead(oldToken);
    expect(refused.statusCode).toBe(401);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe(
      "AUTH_REQUIRED",
    );
    expect(
      (await rewardsRead(await token(rotated.clientSecret))).statusCode,
    ).toBe(200);
  });
});

describe("Widget authentication lookup on PostgreSQL", () => {
  it("distinguishes an unknown Program from an existing Program without a secret", async () => {
    const { projectId, programId, workspaceId } = world.p3;
    await client`DELETE FROM project_secret WHERE project_id = ${projectId}`;
    const lines: string[] = [];
    const server = Fastify({
      logger: { level: "warn", stream: { write: (line) => lines.push(line) } },
    });
    await server.register(
      fp(
        async (instance) => {
          instance.decorateRequest("db");
          instance.addHook("onRequest", async (request) => {
            request.db = db;
          });
        },
        { name: "coredb-plugin" },
      ),
    );
    await server.register(jwtAuth);
    server.post(
      "/widget",
      { preHandler: server.authenticateWidget("widget:read") },
      () => ({ ok: true }),
    );
    try {
      for (const candidate of ["unknown-program", programId]) {
        const response = await server.inject({
          method: "POST",
          url: "/widget",
          headers: { authorization: `Bearer ${await widgetToken(candidate)}` },
        });
        expect(response.statusCode).toBe(401);
      }
      const logs = lines.map((line) =>
        z
          .object({ level: z.number(), msg: z.string() })
          .passthrough()
          .parse(JSON.parse(line)),
      );
      expect(logs).toEqual([
        expect.objectContaining({
          level: 40,
          event: "widget.auth_rejected",
          reason: "unknown_program",
        }),
        expect.objectContaining({
          level: 50,
          msg: "Project secret not found",
        }),
      ]);
      expect(logs[1]).not.toHaveProperty("event");
      for (const id of ["unknown-program", workspaceId, projectId, programId])
        expect(lines.join("\n")).not.toContain(id);
    } finally {
      await server.close();
    }
  });
});

it("brandChoice: native init, iOS capture and former-member history honor persisted badge choices", async () => {
  if (!app) throw new Error("The API did not start.");
  const server = app;
  const { projectId, workspaceId, programId, clientSecret, referrerExternalId: externalId, enrollmentId, refCode, landingPageUrl } = world.p2;
  const actor = { workspaceId, kind: "user" as const, id: world.users.ownerA.userId };
  const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
  const token = await widgetToken(programId, { secret: clientSecret, participant: { kind: "individual", externalId } });
  const init = async () => {
    const result = await server.inject({ method: "POST", url: "/v1/widget/init", headers: { authorization: "Bearer " + token } });
    expect(result.statusCode).toBe(200);
    expect(result.json()).not.toHaveProperty("referralLink");
    return result.json();
  };
  const save = (showBadge: boolean) => db.update(schema.program).set({ config: { schemaVersion: 1,
    widgetConfig: { ...defaultWidgetConfig, showBadge }, brandConfig: { landingPageUrl } } }).where(eq(schema.program.id, programId));
  await db.update(schema.program).set({ config: { schemaVersion: 1, widgetConfig: defaultWidgetConfig,
    brandConfig: {} } }).where(eq(schema.program.id, programId));
  expect(await init()).toMatchObject({ status: "enrolled", referralLinks: [{ refCode, url: null }],
    widgetConfig: { referralLink: "", referralCode: refCode } });
  await save(true);
  await db.update(schema.project).set({ appStoreId: "12345", iosInterstitial: true }).where(eq(schema.project.id, projectId));
  for (const showBadge of [true, false, null, undefined]) {
    const { handoffToken } = await run(createTouch(actor, { projectId, refCode }));
    if (typeof showBadge === "boolean") {
      await save(showBadge);
      expect(await init()).toMatchObject({ status: "enrolled", programId, enrollmentId, showBranding: showBadge,
        referralLinks: [{ refCode }], widgetConfig: { showBadge, referralCode: refCode } });
    } else {
      // Older JSON can omit the option; it isn't a valid new editor value.
      await db.update(schema.program).set({ config: showBadge === null ?
        sql`jsonb_set(config, '{widgetConfig,showBadge}', 'null'::jsonb)` : sql`config #- '{widgetConfig,showBadge}'` })
        .where(eq(schema.program.id, programId));
    }
    const captured = await server.inject({ method: "POST", url: "/v1/capture", payload: { handoffToken } });
    expect(captured.statusCode).toBe(200);
    expect(captured.json().app).toMatchObject({ iosInterstitial: true, showBranding: showBadge !== false });
  }
  await save(false);
  await run(endEnrollment(actor, { projectId, enrollmentId }));
  for (const showBadge of [false, true]) {
    await save(showBadge);
    expect(await init()).toMatchObject({ status: "not_enrolled", referralLinks: [], history: { programId,
      showBranding: showBadge, widgetConfig: { showBadge, referralLink: "" } } });
  }
  await run(updateProject(actor, { projectId, url: null }));
  const refer = await buildRefer({ env: silentProductionEnv, db });
  try {
    const response = await refer.inject({ url: "/" + refCode + "?to=https://else.test" });
    expect(response.statusCode).toBe(307);
    expect(response.headers.location).toBe(landingPageUrl);
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
  } finally { await refer.close(); }
});
