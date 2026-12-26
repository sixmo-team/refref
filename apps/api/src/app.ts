import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { authConfigFromEnv } from "@refref/auth";
import {
  coredbPlugin,
  errorServerOptions,
  errorsPlugin,
  loggerOptions,
  registerRequestLimits,
  type RequestLimit,
} from "@refref/utils";
import { schema, type DBType } from "@refref/coredb";
import {
  webhookTransportFromEnv,
  type WebhookTransport,
} from "@refref/referral";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import healthRoutes from "./routes/health.js";
import openapiRoutes from "./routes/openapi.js";
import betterAuthPlugin from "./plugins/better-auth.js";
import jwtAuthPlugin from "./plugins/jwt-auth.js";
import widgetActivityRoutes from "./routes/v1/widget/activity.js";
import widgetInitRoutes from "./routes/v1/widget/init.js";
import captureRoutes from "./routes/v1/capture.js";
import referralIntakeRoutes from "./routes/v1/referral-intake.js";
import catalogRoutes from "./routes/v1/catalog.js";
import partnerRoutes from "./routes/partner/index.js";
import { classicPaths } from "./routes/partner/profile.js";
import type { ApiEnv } from "./env.js";

/**
 * The request limits of `/v1`, each in a window of one minute: an API key, the participant of a Widget token (so one end user
 * never blocks the Widget of a Project), and the client IP of a request with
 * neither (`POST /v1/capture`).
 */
export interface V1RequestLimits {
  apiKey: RequestLimit;
  widgetParticipant: RequestLimit;
  /** All the Widget requests of a Project, whatever participant they name. */
  widgetProject: RequestLimit;
  clientIp: RequestLimit;
}

const v1RequestLimits: V1RequestLimits = {
  apiKey: { max: 1200, windowMs: 60_000 },
  widgetParticipant: { max: 60, windowMs: 60_000 },
  widgetProject: { max: 10_000, windowMs: 60_000 },
  clientIp: { max: 60, windowMs: 60_000 },
};

export async function buildApp(options: {
  env: ApiEnv;
  db?: DBType;
  webhookTransport?: WebhookTransport;
  /** Tests give lower limits. */
  requestLimits?: V1RequestLimits;
}): Promise<FastifyInstance> {
  const { env } = options;

  // Initialize database connection
  const client = options.db ? undefined : postgres(env.DATABASE_URL);
  const db = options.db ?? drizzle(client!, { schema });

  const app = Fastify({
    ...errorServerOptions,
    // Behind a reverse proxy, the client IP of a request limit comes from
    // the forwarding headers.
    trustProxy: env.TRUST_PROXY,
    logger: loggerOptions(env.LOG_LEVEL),
  });

  app.addHook("onClose", async () => {
    await client?.end({ timeout: 5 });
  });

  await app.register(errorsPlugin);

  const tracking = "/tracking/v1";
  const landing = tracking + classicPaths.landing;
  // The consent-bound landing record is server-to-server. Fastify CORS
  // answers wildcard OPTIONS before the route's own access checks.
  app.addHook("onRequest", async (request, reply) => {
    if (request.method === "OPTIONS" && (request.url === landing || request.url.startsWith(landing + "?")))
      return reply.code(403).send();
  });

  // CORS reflects every origin and allows no credentials: browsers call the
  // Widget routes and the handoff exchange (POST /v1/capture) from the pages
  // of each Project.
  await app.register(cors, {
    origin: true,
  });

  // Register coredb plugin with database instance
  await app.register(coredbPlugin, { db });

  // The Better Auth configuration of core. Only core mounts its handler;
  // this app verifies API keys with it.
  await app.register(betterAuthPlugin, {
    config: authConfigFromEnv(env, {
      db,
      schema,
      sendEmail: async () => {
        throw new Error("API does not send email");
      },
      logger: {
        info: (message) => app.log.info(message),
        error: (message, meta) => app.log.error({ error: meta?.error }, message),
      },
    }),
  });
  await app.register(jwtAuthPlugin);

  // Register health check routes
  await app.register(healthRoutes);

  // Register OpenAPI spec route
  await app.register(openapiRoutes, { env });

  await app.register(partnerRoutes, { prefix: tracking, env });

  // Register v1 API routes
  await app.register(
    async (fastify) => {
      // Each route counts after its authentication: a key, the participant of
      // a Widget token, or the client IP of an unauthenticated request.
      const limits = options.requestLimits ?? v1RequestLimits;
      await registerRequestLimits(fastify, db, (request) =>
        request.apiKey
          ? { key: `v1:key:${request.apiKey.id}`, ...limits.apiKey }
          : request.user
            ? {
                key: `v1:widget:${request.user.projectId}:${request.user.participantKind}:${request.user.sub}`,
                ...limits.widgetParticipant,
              }
            : { key: `v1:ip:${request.ip}`, ...limits.clientIp },
      );
      // Widget routes. A Project also has a ceiling for all its Widget
      // requests: a backend that signs tokens for any participant ID cannot
      // rotate the IDs to send without limit.
      await fastify.register(async (widget) => {
        await registerRequestLimits(widget, db, (request) => ({
          key: `v1:widget-project:${request.user?.projectId ?? ""}`,
          ...limits.widgetProject,
        }));
        await widget.register(widgetInitRoutes, {
          prefix: "/widget",
          referralHostUrl: env.REFERRAL_HOST_URL,
        });
        await widget.register(widgetActivityRoutes, { prefix: "/widget" });
      });
      // The landing script's handoff exchange; the handoff is its credential.
      await fastify.register(captureRoutes);

      const webhookTransport =
        options.webhookTransport ??
        webhookTransportFromEnv(
          env.WEBHOOK_ALLOWED_ORIGINS,
          env.WEBHOOK_ALLOW_PRIVATE_TARGETS,
        );
      await fastify.register(referralIntakeRoutes);
      // The management operations.
      await fastify.register(catalogRoutes, { webhookTransport });
    },
    { prefix: "/v1" },
  );

  return app;
}
