import { originSchema, parseUrl, signInMethodsFromEnv, type AuthAppConfig } from "@refref/types";

/** The build variables of the webapp. */
export type WebappEnv = Pick<
  ImportMetaEnv,
  | "VITE_CORE_URL"
  | "VITE_API_URL"
  | "VITE_AUTH_APP_URL"
  | "VITE_REFER_URL"
  | "VITE_ASSETS_URL"
  | "VITE_PARTNER_ORIGIN"
  | "VITE_CONSOLE_INVITE_ENABLED"
  | "VITE_DOCS_ORIGIN"
  | "VITE_COMMUNITY_URL"
  | "VITE_ENABLE_PASSWORD_AUTH"
  | "VITE_ENABLE_MAGIC_LINK_AUTH"
  | "VITE_DISABLE_SIGN_UP"
  | "VITE_ENABLED_SOCIAL_AUTH"
>;

export interface WebappConfig {
  /** Core: Better Auth at `/api/auth/*` and the Console API at `/apps/v1/*`. */
  coreURL: string;
  /** The product API, the host of the install snippets of a Program. */
  apiURL: string;
  /** The auth app: sign-in, and the base of the better-auth-ui callbacks. */
  authAppURL: string;
  /** The referral redirect service, the host of share links. */
  referURL: string;
  /** The Assets service, the host of the browser bundles. */
  assetsURL: string;
  /** The partner entry point, distinct from native referral redirects. */
  partnerOrigin: string;
  consoleInviteEnabled: boolean;
  docsOrigin?: string;
  communityURL?: string;
  /** The sign-in methods of core, for the better-auth-ui provider. */
  signInMethods: AuthAppConfig["signInMethods"];
}

/** Navigation only. Never fetch, preconnect or forward the Console URL. */
function helpURL(name: string, value?: string): string | undefined {
  if (!value) return undefined;
  const url = parseUrl(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port === "0" ||
    url.search || url.hash || (name === "VITE_DOCS_ORIGIN" ? url.origin !== value :
      value !== url.origin && value !== url.href)) {
    throw new Error(`${name} must be a canonical HTTPS address without credentials or parameters`);
  }
  return value;
}
/** An HTTP(S) origin with no path or trailing slash, as core requires. */
function origin(name: string, value: string | undefined, fallback: string) {
  const url = value || fallback;
  if (!originSchema.safeParse(url).success)
    throw new Error(
      `${name} must be an HTTP(S) origin with no path or trailing slash`,
    );
  return url;
}

/**
 * The static build-time configuration of the webapp. An empty value counts
 * as unset. Without a variable, a build uses the local service on its
 * default port. The sign-in method flag has the name and default of the auth
 * app, because both apps describe the same core.
 */
export function webappConfigFromEnv(env: WebappEnv): WebappConfig {
  const invite = env.VITE_CONSOLE_INVITE_ENABLED;
  if (invite && invite !== "true" && invite !== "false")
    throw new Error("VITE_CONSOLE_INVITE_ENABLED must be true or false");
  return {
    coreURL: origin(
      "VITE_CORE_URL",
      env.VITE_CORE_URL,
      "http://localhost:3004",
    ),
    apiURL: origin("VITE_API_URL", env.VITE_API_URL, "http://localhost:3001"),
    authAppURL: origin(
      "VITE_AUTH_APP_URL",
      env.VITE_AUTH_APP_URL,
      "http://localhost:3006",
    ),
    referURL: origin(
      "VITE_REFER_URL",
      env.VITE_REFER_URL,
      "http://localhost:3002",
    ),
    assetsURL: origin(
      "VITE_ASSETS_URL",
      env.VITE_ASSETS_URL,
      "http://localhost:3005",
    ),
    partnerOrigin: origin("VITE_PARTNER_ORIGIN", env.VITE_PARTNER_ORIGIN, "http://localhost:4310"),
    consoleInviteEnabled: invite === "true",
    docsOrigin: helpURL("VITE_DOCS_ORIGIN", env.VITE_DOCS_ORIGIN),
    communityURL: helpURL("VITE_COMMUNITY_URL", env.VITE_COMMUNITY_URL),
    signInMethods: signInMethodsFromEnv(env),
  };
}
