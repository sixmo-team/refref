import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import {
  coredbPlugin,
  errorServerOptions,
  errorsPlugin,
  loggerOptions,
} from "@refref/utils";
import { schema, type DBType } from "@refref/coredb";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import healthRoutes from "./routes/health.js";
import referralRedirectRoutes from "./routes/r.js";
import partnerRedirects from "./routes/partner.js";
import type { ReferEnv } from "./env.js";

export async function buildApp(options: {
  env: ReferEnv;
  db?: DBType;
}): Promise<FastifyInstance> {
  const { env } = options;

  // Initialize database connection
  const client = options.db ? undefined : postgres(env.DATABASE_URL);
  const db = options.db ?? drizzle(client!, { schema });

  const app = Fastify({
    ...errorServerOptions,
    trustProxy: env.TRUST_PROXY,
    logger: loggerOptions(env.LOG_LEVEL),
  });

  app.addHook("onClose", async () => {
    await client?.end({ timeout: 5 });
  });

  await app.register(errorsPlugin);

  // Register CORS plugin with permissive settings for public endpoints
  await app.register(cors, {
    origin: true,
  });

  // Register rate limiting plugin
  // Global rate limit (applies to all routes unless overridden)
  await app.register(rateLimit, {
    global: true,
    // High enough that normal traffic is not blocked.
    max: 10_000,
    timeWindow: "1 minute",
    skipOnError: true, // Don't count failed requests against the limit
    errorResponseBuilder: () => {
      return {
        statusCode: 429,
        error: "Too Many Requests",
        message: "Rate limit exceeded. Please try again later.",
      };
    },
  });

  // Register coredb plugin with database instance
  await app.register(coredbPlugin, { db });

  // Register health check routes
  await app.register(healthRoutes);

  // Register referral redirect routes (/:code and /:projectSlug/:slug)
  if (env.PARTNER_ORIGIN && env.REFERRAL_HOST_URL) {
    await app.register(partnerRedirects, { host: new URL(env.PARTNER_ORIGIN).host });
    await app.register(referralRedirectRoutes, { host: new URL(env.REFERRAL_HOST_URL).host });
  } else {
    await app.register(referralRedirectRoutes);
  }

  return app;
}
