import { z } from "zod";
import { parseUrl } from "./http-url";

/**
 * An HTTP(S) origin: a scheme, a host, and a port, with no path or trailing
 * slash. The one rule for the app origins: the auth variables of core
 * (`authEnvSchema` in `@refref/auth`) and the build variables of the auth app
 * use it.
 */
export const originSchema = z.url({ protocol: /^https?$/ }).refine(
  (value) => parseUrl(value)?.origin === value,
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

export const profileImageTypes = ["image/png", "image/jpeg", "image/webp"];

// Leave room for the rest of the JSON envelope below the 256 KiB proxy limit.
// Read only the signature and trailer; never fetch URLs from an OAuth profile.
export function safeProfileImage(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 250 * 1024) return;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return;
  const [, type, data] = match;
  if (!data || data.length < 36 || data.length % 4) return;
  const head = atob(data.slice(0, 32));
  const tail = atob(data.slice(-16));
  if (type === "image/png" && head.startsWith("\x89PNG\r\n\x1a\n\0\0\0\rIHDR") &&
      tail.endsWith("IEND\xaeB`\x82")) return value;
  if (type === "image/jpeg" && head.startsWith("\xff\xd8\xff") && tail.endsWith("\xff\xd9")) return value;
  if (type === "image/webp" && head.startsWith("RIFF") && /^WEBPVP8[ LX]/.test(head.slice(8))) {
    const size = head.charCodeAt(4) | head.charCodeAt(5) << 8 | head.charCodeAt(6) << 16 | head.charCodeAt(7) << 24;
    if (size + 8 === (data.length - 16) / 4 * 3 + tail.length) return value;
  }
}

/** Unlike Zod's permissive defaults, operator flags only accept these two literals. */
export const envFlag = z.stringbool({ truthy: ["true"], falsy: ["false"], case: "sensitive" });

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
  const flag = envFlag.safeParse(value);
  if (!flag.success) throw new Error(`${name} must be true or false`);
  return flag.data;
}
