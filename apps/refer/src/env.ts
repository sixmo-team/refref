import { envFlag, originSchema, parseServerEnv, serverEnvFields } from "@refref/types";
import { z } from "zod";

/** Every environment variable that the redirect service reads. */
const envSchema = z.object({
  ...serverEnvFields(3002),
  REFERRAL_HOST_URL: originSchema.optional(),
  TRUST_PROXY: envFlag.default(false),
});

export type ReferEnv = z.infer<typeof envSchema>;

/**
 * Parses the redirect service environment once at startup. An empty value counts as unset.
 * Throws one message that names each missing or invalid variable and shows no value.
 */
export function parseEnv(source: NodeJS.ProcessEnv): ReferEnv {
  const env = parseServerEnv("redirect service environment", source, envSchema);
  const { NODE_ENV, PARTNER_ORIGIN: partner, REFERRAL_HOST_URL: native } = env;
  if (partner && (!native || new URL(native).host === new URL(partner).host || (NODE_ENV === "production" &&
      (!partner.startsWith("https://") || !native.startsWith("https://")))))
    throw new Error("PARTNER_ORIGIN requires a distinct REFERRAL_HOST_URL");
  return env;
}
