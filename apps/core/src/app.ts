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
import { schema, type DBType } from "@refref/coredb";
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
import authRoutes from "./auth.js";
import consoleRoutes from "./console-routes.js";
import consoleScope from "./console.js";
import type { CoreEnv } from "./env.js";
import healthRoutes from "./health.js";
import { mailSender } from "./mail.js";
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
        ...browserScope,
        routes:
          options.consoleRoutes ??
          (async (scope) => {
            await scope.register(consoleRoutes, {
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
