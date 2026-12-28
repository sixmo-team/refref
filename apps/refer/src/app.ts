import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import {
  coredbPlugin,
  errorServerOptions,
  errorsPlugin,
  loggerOptions,
} from "@refref/utils";
import type { DBType } from "@refref/coredb";
import healthRoutes from "./routes/health.js";
import referralRedirectRoutes from "./routes/r.js";
import partnerRedirects from "./routes/partner.js";
import type { ReferEnv } from "./env.js";

export async function buildApp(options: {
  env: ReferEnv;
  db?: DBType;
}): Promise<FastifyInstance> {
  const { env } = options;

  const app = Fastify({
    ...errorServerOptions,
    // Imported product and vanity slugs can each exceed Fastify's 100-character default.
    ...(env.PARTNER_ORIGIN && env.REFERRAL_HOST_URL && { routerOptions: { maxParamLength: 128 } }),
    trustProxy: env.TRUST_PROXY,
    logger: loggerOptions(env.LOG_LEVEL),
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

  await app.register(coredbPlugin, options.db ? { db: options.db } : { databaseUrl: env.DATABASE_URL });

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
