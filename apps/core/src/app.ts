import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import Fastify, {
  type FastifyInstance,
  type FastifyPluginAsync,
} from "fastify";
import cors from "@fastify/cors";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import postgres from "postgres";
import { appsV1Prefix } from "@refref/api-contracts/apps/v1";
import { authConfigFromEnv, getAuth, type EmailSender } from "@refref/auth";
import { consumeRequestLimit, schema, verifiedPerson, type DBType } from "@refref/coredb";
import {
  webhookTransportFromEnv,
  type WebhookTransport,
} from "@refref/referral";
import {
  coredbPlugin,
  errorServerOptions,
  errorsPlugin,
  notFoundHandler,
  loggerOptions,
  type RequestLimit,
} from "@refref/utils";
import authRoutes, { privateNoStore } from "./auth.js";
import { clientCodes, diagnosticsFrame, directory, localDiagnostics } from "./local-diagnostics.js";
import consoleRoutes from "./console-routes.js";
import consoleScope from "./console.js";
import type { CoreEnv } from "./env.js";
import healthRoutes from "./health.js";
import { mailSender } from "./mail-sender.js";
import partnerScope from "./partner.js";
import { startReferralWorker } from "./referral-worker.js";

/** Per-user scope budgets, or per IP for partner rules documents. */
const consoleRequestLimit: RequestLimit = { max: 600, windowMs: 60_000 };

/**
 * The server of the first-party browser apps: Better Auth at `/api/auth/*`
 * and the separate Console and partner scopes of `/apps/v1`. With
 * `REFERRAL_WORKER_ENABLED`, it also runs the referral worker.
 */
export async function buildApp(options: {
  env: CoreEnv;
  /** A database to use instead of a new connection to `DATABASE_URL`. */
  db?: DBType;
  webhookTransport?: WebhookTransport;
  /**
   * The routes of the Console scope instead of the Console routes. Only
   * the guard tests give routes.
   */
  consoleRoutes?: FastifyPluginAsync;
  /** The request limit of each browser scope. Only tests give one. */
  requestLimit?: RequestLimit;
  /** Where the log lines go instead of stdout. Only tests give one. */
  logStream?: { write(line: string): void };
  /** Required only for explicit in-process test capture. */
  sendEmail?: EmailSender;
  /** Disposable storage only for the isolated test runner. */
  diagnosticsDirectory?: string;
}): Promise<FastifyInstance> {
  const { env } = options;
  let client: postgres.Sql | undefined;
  let db = options.db;
  if (!db) {
    client = postgres(env.DATABASE_URL);
    db = drizzle(client, { schema });
  }

  const app = Fastify({
    ...errorServerOptions,
    // Behind a reverse proxy, the client IP comes from the forwarding
    // headers.
    trustProxy: env.TRUST_PROXY,
    logger: {
      ...loggerOptions(env.LOG_LEVEL),
      ...(options.logStream && { stream: options.logStream }),
    },
  });

  let stopWorker: (() => Promise<void>) | undefined;
  app.addHook("onClose", async () => {
    // The running pass ends before its pool closes.
    await stopWorker?.();
    await client?.end({ timeout: 5 });
  });

  await app.register(errorsPlugin);
  // Credentialed CORS only for a trusted origin. Another origin gets no CORS
  // headers, and its preflight gets 404.
  const origins = new Set(env.TRUSTED_ORIGINS);
  await app.register(cors, {
    origin: (origin, callback) =>
      callback(null, origin !== undefined && origins.has(origin)),
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "X-RefRef-User"],
    maxAge: 7200,
  });
  await app.register(coredbPlugin, { db });

  const diagnostics = env.REFREF_LOCAL_DIAGNOSTICS && env.REFREF_INSTALLATION_ID
    ? localDiagnostics({
        installation: env.REFREF_INSTALLATION_ID,
        directory: env.NODE_ENV === "test" ? options.diagnosticsDirectory ?? directory : directory,
      }, () => app.log.warn("Local diagnostics unavailable"))
    : undefined;
  if (diagnostics) app.addHook("onClose", async () => diagnostics.close());

  // Only Core has the private mail profile. API verifies keys without it.
  const auth = getAuth(
    authConfigFromEnv(env, {
      db,
      schema,
      logger: {
        info: (message) => app.log.info(message),
        error: (message, meta) => app.log.error({ error: meta?.error }, message),
      },
      sendEmail: mailSender(env, options.sendEmail),
      recordDiagnostic: diagnostics?.record,
    }),
  );
  // Fastify runs onClose in reverse registration order, before pool shutdown.
  app.addHook("onClose", async () => auth.drainMail());
  const webhookTransport =
    options.webhookTransport ??
    webhookTransportFromEnv(
      env.WEBHOOK_ALLOWED_ORIGINS,
      env.WEBHOOK_ALLOW_PRIVATE_TARGETS,
    );

  await app.register(healthRoutes);
  await app.register(authRoutes, {
    auth,
    baseURL: env.CORE_URL,
    consoleOrigins: env.TRUSTED_ORIGINS,
  });
  if (diagnostics) {
    const path = `${appsV1Prefix}/local-diagnostics`;
    const script = diagnosticsFrame(env.APP_URL);
    const hash = createHash("sha256").update(script).digest("base64");
    app.get(`${path}/frame`, async (request, reply) => {
      reply.header("cache-control", privateNoStore);
      if (request.headers["sec-fetch-dest"] !== "iframe" || request.url !== `${path}/frame`)
        return reply.code(403).send();
      return reply.type("text/html; charset=utf-8")
        .header("content-security-policy", `default-src 'none'; script-src 'sha256-${hash}'; connect-src 'self'; frame-ancestors ${env.APP_URL}; base-uri 'none'; form-action 'none'`)
        .send(`<!doctype html><script>${script}</script>`);
    });
    const input = z.strictObject({ code: z.enum(clientCodes) });
    app.post(path, { bodyLimit: 64 }, async (request, reply) => {
      reply.header("cache-control", privateNoStore);
      if (request.headers.origin !== env.CORE_URL || request.headers["sec-fetch-site"] !== "same-origin")
        return reply.code(403).send();
      const parsed = input.safeParse(request.body);
      if (!parsed.success || request.url !== path) return reply.code(400).send();
      const cookie = request.headers.cookie;
      const session = cookie ? await auth.api.getSession({ headers: new Headers({ cookie }) }) : null;
      if (!session) return reply.code(401).send();
      const userId = session.user.id;
      if (!await verifiedPerson(app.db, userId)) return reply.code(403).send();
      const workspace = session.session.activeOrganizationId ?? undefined;
      if (workspace) {
        const member = schema.workspaceMember;
        const membership = await app.db.query.workspaceMember.findFirst({
          columns: { id: true },
          where: and(eq(member.workspaceId, workspace), eq(member.userId, userId)),
        });
        if (!membership) return reply.code(403).send();
      }
      const limit = await consumeRequestLimit(app.db, `diagnostics:${userId}`, 60_000);
      if (limit.current > 5) return reply.code(429).send();
      diagnostics.record({ type: "client_error", code: parsed.data.code, workspace });
      return reply.code(204).send();
    });
  }
  // The browser APIs. An unknown path of the prefix gets the not-found answer
  // of this scope, without a guard. The Zod compilers validate each request
  // and serialize each response.
  await app.register(
    async (apps) => {
      apps.setNotFoundHandler(notFoundHandler);
      apps.setValidatorCompiler(validatorCompiler);
      apps.setSerializerCompiler(serializerCompiler);
      const browserScope = {
        auth,
        trustedOrigins: env.TRUSTED_ORIGINS,
        requestLimit: options.requestLimit ?? consoleRequestLimit,
      };
      await apps.register(partnerScope, browserScope);
      await apps.register(consoleScope, {
        appOrigin: env.APP_URL,
        ...browserScope,
        routes:
          options.consoleRoutes ??
          (async (scope) => {
            await scope.register(consoleRoutes, {
              invite: env.CONSOLE_INVITE_PROJECT_ID && env.CONSOLE_INVITE_PROGRAM_ID && env.PARTNER_ORIGIN
                ? { projectId: env.CONSOLE_INVITE_PROJECT_ID, programId: env.CONSOLE_INVITE_PROGRAM_ID,
                    partnerOrigin: env.PARTNER_ORIGIN } : undefined,
              webhookTransport,
              leaveWorkspace: auth.leaveWorkspace,
              editWorkspaceMember: auth.editWorkspaceMember,
            });
          }),
      });
    },
    { prefix: appsV1Prefix },
  );

  if (env.REFERRAL_WORKER_ENABLED)
    app.addHook("onReady", async () => {
      stopWorker = startReferralWorker(db, app.log, webhookTransport);
    });
  return app;
}
