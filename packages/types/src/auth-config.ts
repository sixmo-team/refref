import { z } from "zod";

/**
 * An HTTP(S) origin: a scheme, a host, and a port, with no path or trailing
 * slash. The one rule for the app origins: the auth variables of core
 * (`authEnvSchema` in `@refref/auth`) and the build variables of the auth app
 * use it.
 */
export const originSchema = z.url({ protocol: /^https?$/ }).refine(
  // The URL check reports a value that is not a URL.
  (value) => !URL.canParse(value) || new URL(value).origin === value,
  "Expected an origin, such as https://app.example.com, with no path or trailing slash",
);

/**
 * The configuration of the auth app: the enabled sign-in methods, the Console
 * root, and the trusted app origins. The auth app makes it from its build
 * variables.
 */
export const authAppConfigSchema = z.object({
  signInMethods: z.object({
    password: z.boolean(),
    magicLink: z.boolean(),
    signUp: z.boolean(),
    google: z.boolean(),
  }),
  appURL: originSchema,
  trustedOrigins: z.array(originSchema),
});

export type AuthAppConfig = z.infer<typeof authAppConfigSchema>;

/** Both SPAs expose only the login methods enabled by their operator. */
export function signInMethodsFromEnv(env: {
  VITE_ENABLE_PASSWORD_AUTH?: string;
  VITE_ENABLE_MAGIC_LINK_AUTH?: string;
  VITE_DISABLE_SIGN_UP?: string;
  VITE_ENABLED_SOCIAL_AUTH?: string;
}): AuthAppConfig["signInMethods"] {
  const providers = env.VITE_ENABLED_SOCIAL_AUTH?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  if (providers.some((name) => name !== "google"))
    throw new Error("VITE_ENABLED_SOCIAL_AUTH contains an unsupported provider");
  const password = flag("VITE_ENABLE_PASSWORD_AUTH", env.VITE_ENABLE_PASSWORD_AUTH, true);
  const google = providers.includes("google");
  const magicLink = flag("VITE_ENABLE_MAGIC_LINK_AUTH", env.VITE_ENABLE_MAGIC_LINK_AUTH, false);
  if (!password && !google && !magicLink) throw new Error("Enable at least one sign-in method");
  return { password, magicLink, google, signUp: !flag("VITE_DISABLE_SIGN_UP", env.VITE_DISABLE_SIGN_UP, false) };
}

/** `true` or `false`. An empty or missing value gives the fallback. */
function flag(name: string, value: string | undefined, fallback: boolean) {
  if (!value) return fallback;
  if (value !== "true" && value !== "false")
    throw new Error(`${name} must be true or false`);
  return value === "true";
}
