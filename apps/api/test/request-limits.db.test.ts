import { createRequire } from "node:module";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { createTouch } from "@refref/referral";
import {
  coredbPlugin,
  errorServerOptions,
  errorsPlugin,
  loggerOptions,
  registerRequestLimits,
} from "@refref/utils";
import {
  connectDatabase,
  startPostgres,
} from "../../../packages/coredb/test/disposable-postgres.js";
import {
  createTenantWorld,
  migratedDatabase,
} from "../../../packages/coredb/test/tenant-world.js";
import { buildApp, type V1RequestLimits } from "../src/app.js";
import captureRoutes from "../src/routes/v1/capture.js";
import { silentProductionEnv } from "./utils/env.js";

const { listenPrivate } = createRequire(import.meta.url)(
  "../../core/scripts/listeners.mjs",
) as {
  listenPrivate(
    listeners: { app: FastifyInstance; host: string; port: number }[],
    startWorker: undefined,
    closePool: () => Promise<void>,
  ): Promise<() => Promise<void>>;
};

// The `/v1` request limits count in PostgreSQL, so two instances of
// the API share each count.
const limits: V1RequestLimits = {
  apiKey: { max: 100, windowMs: 60_000 },
  widgetParticipant: { max: 100, windowMs: 60_000 },
  widgetProject: { max: 100, windowMs: 60_000 },
  clientIp: { max: 2, windowMs: 60_000 },
};

let cluster: Awaited<ReturnType<typeof startPostgres>> | undefined;
let db: DBType;
let first: FastifyInstance | undefined;
let second: FastifyInstance | undefined;

beforeAll(async () => {
  cluster = await startPostgres();
  db = drizzle(await migratedDatabase(cluster, "api_request_limits"), {
    schema,
  });
  const app = () =>
    buildApp({ env: silentProductionEnv, db, requestLimits: limits });
  [first, second] = await Promise.all([app(), app()]);
}, 60_000);
afterAll(async () => {
  await Promise.all([first?.close(), second?.close()]);
  await cluster?.close();
}, 15_000);

const capture = (app: FastifyInstance | undefined, remoteAddress: string) => {
  if (!app) throw new Error("The API did not start.");
  return app.inject({
    method: "POST",
    url: "/v1/capture",
    remoteAddress,
    payload: { handoff: "not-a-handoff" },
  });
};

// Use the API's actual capture handler and limit store with an in-memory
// Pino destination. No request or driver error should reach stdout.
async function loggedCaptureApi(database: DBType) {
  const lines: string[] = [];
  const app = Fastify({
    ...errorServerOptions,
    logger: {
      ...loggerOptions("trace"),
      stream: { write: (line) => lines.push(line) },
    },
  });
  await app.register(errorsPlugin);
  await app.register(coredbPlugin, { db: database });
  await registerRequestLimits(app, database, (request) => ({
    ...limits.clientIp,
    key: `v1:ip:${request.ip}`,
  }));
  await app.register(captureRoutes, { prefix: "/v1" });
  const request = (handoffToken: string) =>
    app.inject({
      method: "POST",
      url: "/v1/capture?token=canary-query",
      remoteAddress: "203.0.113.42",
      headers: { cookie: "session=canary-cookie", authorization: "Bearer canary-header" },
      payload: { handoffToken },
    });
  return { app, lines, request };
}

const connections = async (database: string) => {
  const rows = await db.$client`
    SELECT pid FROM pg_stat_activity
    WHERE datname = ${database} AND backend_type = 'client backend'`;
  return rows.map(({ pid }) => pid);
};

describe("/v1 request limits", () => {
  it("shares the count of a client IP between instances and answers 429 with Retry-After", async () => {
    // The handoff does not verify, but each request counts first.
    expect((await capture(first, "203.0.113.7")).statusCode).toBe(400);
    expect((await capture(second, "203.0.113.7")).statusCode).toBe(400);
    const limited = await capture(first, "203.0.113.7");
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({
      error: { code: "RATE_LIMIT_EXCEEDED" },
    });
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(limited.headers["retry-after"])).toBeLessThanOrEqual(60);
    // Another client has its own count.
    expect((await capture(second, "203.0.113.8")).statusCode).toBe(400);
  });

  it("refuses a key over its limit from memory, with no database count", async () => {
    const count = async () => {
      const [row] = await db
        .select({ count: schema.requestLimit.count })
        .from(schema.requestLimit)
        .where(eq(schema.requestLimit.key, "v1:ip:203.0.113.9"));
      return row?.count;
    };
    for (let index = 0; index < 3; index += 1)
      await capture(first, "203.0.113.9");
    expect(await count()).toBe(3);
    const limited = await capture(first, "203.0.113.9");
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(await count()).toBe(3);
  });

  it("starts a new window when the last one ended", async () => {
    await db
      .update(schema.requestLimit)
      .set({ resetAt: new Date(Date.now() - 1000) });
    expect((await capture(second, "203.0.113.7")).statusCode).toBe(400);
  });
});

describe("API pool ownership", () => {
  it("sharedPool: serves a signed handoff after a borrower closes, then drains once on concurrent stops", async () => {
    if (!cluster) throw new Error("The test cluster did not start.");
    const database = await cluster.createMigratedDatabase("api_shared");
    // connectDatabase leaves shutdown to the private listener owner, not
    // cluster.close(), whose forced drop could otherwise conceal leaks.
    const client = connectDatabase(cluster.url("api_shared"));
    const shared = drizzle(client, { schema });
    const { app, lines, request } = await loggedCaptureApi(shared);
    const closed: string[] = [];
    app.addHook("onClose", async () => {
      closed.push("capture");
    });
    const stop = await listenPrivate(
      [{ app, host: "127.0.0.1", port: 0 }],
      undefined,
      async () => {
        closed.push("pool");
        try {
          // Even the last Fastify borrower must leave its owner's pool open.
          await client`SELECT 1`;
        } finally {
          await client.end({ timeout: 5 });
        }
      },
    );
    try {
      const { p1, users } = await createTenantWorld(client);
      const touch = await Effect.runPromise(
        createTouch(
          { kind: "user", id: users.ownerA.userId, workspaceId: p1.workspaceId },
          { projectId: p1.projectId, refCode: p1.refCode },
        ).pipe(Effect.provideService(Database, shared)),
      );
      const borrower = await buildApp({
        env: silentProductionEnv, db: shared, requestLimits: limits,
      });
      try {
        expect((await capture(borrower, "203.0.113.42")).statusCode).toBe(400);
      } finally {
        await borrower.close();
        closed.push("api");
      }

      const accepted = await request(touch.handoffToken);
      expect(accepted.statusCode).toBe(200);
      const { handle } = accepted.json<{ handle: string }>();
      expect(handle).toBeTruthy();
      const [attached] = await shared
        .select({ handle: schema.touch.handleId })
        .from(schema.touch)
        .where(eq(schema.touch.id, touch.touchId));
      expect(attached).toEqual({ handle });

      const limited = await request("canary-body");
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toMatchObject({ error: { code: "RATE_LIMIT_EXCEEDED" } });
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
      const text = lines.join("");
      expect(text.includes(touch.handoffToken) || text.includes(handle)).toBe(false);
      expect(text).not.toMatch(/canary-|token=|203\.0\.113\.42|request_limit|insert into/i);
      expect(lines.map((line) => JSON.parse(line) as unknown)).toContainEqual(
        expect.objectContaining({
          level: 30, msg: "Request refused", err: { type: "Error", status: 429 },
        }),
      );
      expect((await connections(database)).length).toBeGreaterThan(0);
    } finally {
      await Promise.all([stop(), stop()]);
    }
    expect(closed).toEqual(["api", "capture", "pool"]);
    await expect.poll(() => connections(database)).toEqual([]);
  });

  it("releases the standalone API's own PostgreSQL sessions on close", async () => {
    if (!cluster) throw new Error("The test cluster did not start.");
    const database = await cluster.createDatabase("api_owned");
    const app = await buildApp({
      env: { ...silentProductionEnv, DATABASE_URL: cluster.url("api_owned") },
    });
    try {
      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toMatchObject({ checks: { database: { ok: true } } });
      expect((await connections(database)).length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
    await expect.poll(() => connections(database)).toEqual([]);
  });

  it("fails closed with sanitized diagnostics if PostgreSQL refuses the limit store connection", async () => {
    if (!cluster) throw new Error("The test cluster did not start.");
    const database = await cluster.createDatabase("canary_offline");
    await db.$client`ALTER DATABASE ${db.$client(database)} WITH ALLOW_CONNECTIONS false`;
    const { app, lines, request } = await loggedCaptureApi(
      drizzle(cluster.connect("canary_offline"), { schema }),
    );
    try {
      const failed = await request("canary-body");
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toMatchObject({ error: { code: "INTERNAL_SERVER_ERROR" } });
      const privateData =
        /canary[-_]|token=|203\.0\.113\.42|refref_test|request_limit|insert into|params:|stack/i;
      // Do not print a raw driver failure in the assertion report either.
      expect(privateData.test(lines.join("") + failed.body)).toBe(false);
      expect(lines.map((line) => JSON.parse(line) as unknown)).toContainEqual(
        expect.objectContaining({
          level: 50,
          msg: "Request failed",
          err: {
            type: "DrizzleQueryError",
            cause: { type: "PostgresError", code: "55000" },
          },
        }),
      );
    } finally {
      await app.close();
    }
  });
});
