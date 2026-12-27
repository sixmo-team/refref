import {
  authAppConfigSchema,
  signInMethodsFromEnv,
  originSchema,
  type AuthAppConfig,
} from "@refref/types";

/** The build variables of the configuration. */
export type AuthAppEnv = Pick<
  ImportMetaEnv,
  | "VITE_APP_URL"
  | "VITE_TRUSTED_ORIGINS"
  | "VITE_ENABLE_PASSWORD_AUTH"
  | "VITE_ENABLE_MAGIC_LINK_AUTH"
  | "VITE_DISABLE_SIGN_UP"
  | "VITE_ENABLED_SOCIAL_AUTH"
>;

/** A comma-separated list. Blank entries are ignored. */
const list = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

/** An HTTP(S) origin with no path or trailing slash, as core requires. */
function origin(name: string, value: string) {
  if (!originSchema.safeParse(value).success)
    throw new Error(
      `${name} must be an HTTP(S) origin with no path or trailing slash`,
    );
  return value;
}

/**
 * The origin of core, where the Better Auth client sends its requests. A
 * build without `VITE_CORE_URL`, or with an empty value, uses the local core.
 */
export const coreURLFromEnv = (env: Pick<ImportMetaEnv, "VITE_CORE_URL">) =>
  origin("VITE_CORE_URL", env.VITE_CORE_URL || "http://localhost:3004");

/**
 * The configuration of the auth app, from its build variables. Each variable
 * has the name of the core variable with a `VITE_` prefix, and the same
 * default and rules, so a local build matches a local core. An empty value
 * counts as unset. Core enforces the sign-in methods and the origins: a value
 * that differs from core only changes what the pages offer.
 */
export function authAppConfigFromEnv(env: AuthAppEnv): AuthAppConfig {
  const appURL = origin(
    "VITE_APP_URL",
    env.VITE_APP_URL || "http://localhost:3000",
  );
  return authAppConfigSchema.parse({
    signInMethods: signInMethodsFromEnv(env),
    appURL,
    // Core also trusts the auth app by default. `safeRedirectTo` never
    // accepts the auth app, so the webapp is enough.
    trustedOrigins: env.VITE_TRUSTED_ORIGINS
      ? list(env.VITE_TRUSTED_ORIGINS).map((entry) =>
          origin("VITE_TRUSTED_ORIGINS", entry),
        )
      : [appURL],
  });
}
