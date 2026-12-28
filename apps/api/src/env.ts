import { authEnvSchema } from "@refref/auth";
import { webhookEnvSchema } from "@refref/referral";
import { envFlag, originSchema, parseServerEnv, serverEnvFields } from "@refref/types";
import { z } from "zod";

/**
 * Every environment variable that the API process reads: the variables of
 * the API and the auth variables of `authEnvSchema` in `@refref/auth`. The API
 * builds the same Better Auth configuration as core, to verify API keys.
 */
function envSchema(production: boolean) {
  // A production start must not fall back to a localhost URL.
  const redirect = z.url({ protocol: /^https?$/ });
  return z.object({
    ...serverEnvFields(3001),
    REFERRAL_HOST_URL: production ? redirect : redirect.default("http://localhost:3002"),
    CLASSIC_API_ORIGIN: originSchema.optional(),
    CLASSIC_REFER_ORIGIN: originSchema.optional(),
    TRUST_PROXY: envFlag.default(false),
  }).and(webhookEnvSchema(production)).and(authEnvSchema(production));
}

export type ApiEnv = z.infer<ReturnType<typeof envSchema>>;

/**
 * Parses the API environment once at startup. An empty value counts as unset.
 * Throws one message that names each missing or invalid variable and shows no value.
 */
export function parseEnv(source: NodeJS.ProcessEnv): ApiEnv {
  const production = source.NODE_ENV === "production";
  const env = parseServerEnv(`API environment${production ? " for production" : ""}`, source, envSchema(production));
  const { CLASSIC_API_ORIGIN: api, CLASSIC_REFER_ORIGIN: refer, PARTNER_ORIGIN: partner } = env;
  if (api || refer) {
    if (!api?.startsWith("https://") || !refer?.startsWith("https://") ||
        !partner?.startsWith("https://") || new Set([api, refer, partner, env.REFERRAL_HOST_URL]).size !== 4)
      throw new Error("Classic API and Refer require separate HTTPS origins");
  }
  if (production && partner && !partner.startsWith("https://"))
    throw new Error("PARTNER_ORIGIN requires HTTPS in production");
  return env;
}
