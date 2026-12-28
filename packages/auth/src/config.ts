import type { schema as coredbSchema, DBType } from "@refref/coredb";
import { envFlag, originSchema } from "@refref/types";
import { z } from "zod";
import type { EmailSender } from "./mail.js";

export interface AuthConfig {
  /**
   * The Better Auth base URL: core, for example https://core.example.com
   */
  baseURL: string;

  /**
   * Base URL of the pages that email links open: the auth app, for example
   * https://auth.example.com. The invitation, password reset, and email
   * verification links use it, and a failed social sign-in returns to its
   * callback page.
   */
  linkBaseURL: string;
  /** The only Console origin allowed to initiate partner enrollment. */
  appURL?: string;

  /**
   * `SameSite` of every Better Auth cookie. Apps on different sites need
   * `"none"`, which also sets `Secure`, because a browser refuses
   * `SameSite=None` without it. Default: `"lax"`, the Better Auth
   * attributes (`SameSite=Lax`, and `Secure` for an HTTPS `baseURL`).
   */
  cookieSameSite?: "lax" | "none";

  /** Required, supplied by the process hosting Better Auth. */
  sendEmail: EmailSender;

  /** Only the serving Core opts in. Bootstrap and transfer never supply a sink. */
  recordDiagnostic?: (event:
    | { type: "user_sign_up" | "session_created" | "sign_out" }
    | { type: "workspace_changed"; workspace: string }
  ) => void;

  /**
   * Database instance
   */
  db: DBType;

  /**
   * Database schema
   */
  schema: typeof coredbSchema;

  /**
   * Enabled social auth providers
   */
  enabledSocialAuth: string[];

  /**
   * Enable password authentication
   */
  enablePasswordAuth: boolean;
  enableMagicLinkAuth?: boolean;
  disableSignUp?: boolean;

  /**
   * Google OAuth credentials (optional)
   */
  google?: {
    clientId: string;
    clientSecret: string;
  };

  /**
   * Logger instance
   */
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>) => void;
  };

  /**
   * The app origins. Better Auth accepts requests and callback URLs from
   * them and from the `baseURL` origin.
   */
  trustedOrigins: string[];

  /**
   * `true`: Better Auth checks the `Origin` (CSRF) and the callback URLs also
   * in a test process (`NODE_ENV=test` or a set `TEST`), where it otherwise
   * skips these checks. Default: `false`, the Better Auth behavior.
   */
  alwaysCheckOrigin?: boolean;
  /** Maximum members, including owners, checked when joining a Workspace. */
  membershipLimit?: number;
  /** Maximum currently pending, unexpired invitations per Workspace. */
  invitationLimit?: number;
}

/** A comma-separated list. Blank entries are ignored. */
const list = <T extends z.ZodType<string, string>>(item: T) =>
  z
    .string()
    .transform((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    )
    .pipe(z.array(item));

/**
 * An HTTPS origin. Better Auth sets `Secure` cookies only for an HTTPS base
 * URL, and a production app origin gets credentialed CORS.
 */
const httpsOrigin = originSchema.refine(
  (value) => !URL.canParse(value) || new URL(value).protocol === "https:",
  "Expected an https:// origin in production",
);

/**
 * The variable of an app origin: an HTTPS origin in production, else an
 * origin with a local default. A production start must not fall back to a
 * local URL. Core also uses it for its other origins.
 */
export const publicOriginSchema = (
  production: boolean,
  localDefault: string,
) => (production ? httpsOrigin : originSchema.default(localDefault));

/**
 * The one copy of the rules of the auth variables, with `APP_URL`, the
 * default of `TRUSTED_ORIGINS`. Core and `apps/api` join this schema to
 * their own variables with `.and()`.
 */
export function authEnvSchema(production: boolean) {
  const appOrigin = production ? httpsOrigin : originSchema;
  const workspaceLimit = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().positive()).default(100);
  const publicOrigin = (localDefault: string) =>
    publicOriginSchema(production, localDefault);
  return z
    .object({
      // The Better Auth base URL: core.
      CORE_URL: publicOrigin("http://localhost:3004"),
      // The webapp. Email links do not use it.
      APP_URL: publicOrigin("http://localhost:3000"),
      // The auth app. The email links open it.
      AUTH_APP_URL: publicOrigin("http://localhost:3006"),
      // The origins of the first-party browser apps. The CORS allowlist of
      // core, the Better Auth trusted origins, and the Origin check of the
      // Console scope of core /apps/v1 use this one list.
      // Default: APP_URL and AUTH_APP_URL.
      TRUSTED_ORIGINS: list(appOrigin).optional(),
      // `none` when the apps are on different sites; `lax` when they share
      // one site, as the localhost defaults do.
      AUTH_COOKIE_SAME_SITE: z.enum(["lax", "none"]).default("lax"),
      // Better Auth reads this from process.env. In production, Better Auth
      // refuses its default secret.
      BETTER_AUTH_SECRET: production ? z.string() : z.string().optional(),
      ENABLE_PASSWORD_AUTH: envFlag.default(true),
      ENABLE_MAGIC_LINK_AUTH: envFlag.default(false),
      DISABLE_SIGN_UP: envFlag.default(false),
      REFREF_TEAM_MEMBER_LIMIT: workspaceLimit,
      REFREF_PENDING_INVITE_LIMIT: workspaceLimit,
      ENABLED_SOCIAL_AUTH: list(z.enum(["google"])).default([]),
      GOOGLE_CLIENT_ID: z.string().optional(),
      GOOGLE_CLIENT_SECRET: z.string().optional(),
    })
    .superRefine((env, context) => {
      if (!env.ENABLE_PASSWORD_AUTH && !env.ENABLE_MAGIC_LINK_AUTH && env.ENABLED_SOCIAL_AUTH.length === 0)
        context.addIssue({
          code: "custom",
          path: ["ENABLE_PASSWORD_AUTH"],
          message: "Enable at least one sign-in method",
        });
      if (!env.ENABLED_SOCIAL_AUTH.includes("google")) return;
      for (const name of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const)
        if (!env[name]?.trim())
          context.addIssue({
            code: "custom",
            path: [name],
            message: "Required when ENABLED_SOCIAL_AUTH lists google",
          });
    })
    .transform(({ TRUSTED_ORIGINS, ...env }) => ({
      ...env,
      TRUSTED_ORIGINS: TRUSTED_ORIGINS ?? [env.APP_URL, env.AUTH_APP_URL],
    }));
}

/**
 * The auth variables, as `authEnvSchema` parses them. `authConfigFromEnv`
 * makes the one configuration from them. `BETTER_AUTH_SECRET` is not here:
 * Better Auth reads it from `process.env`.
 */
export interface AuthEnv extends Omit<
  z.output<ReturnType<typeof authEnvSchema>>,
  "BETTER_AUTH_SECRET" | "ENABLED_SOCIAL_AUTH"
> {
  // Programmatic callers may supply a list wider than the environment allowlist.
  ENABLED_SOCIAL_AUTH: string[];
}

/**
 * The one Better Auth configuration. Core mounts its handler. `apps/api`
 * builds the same instance and only verifies API keys.
 */
export function authConfigFromEnv(
  env: AuthEnv,
  runtime: Pick<AuthConfig, "db" | "schema" | "sendEmail" | "logger" | "recordDiagnostic">,
): AuthConfig {
  return {
    ...runtime,
    baseURL: env.CORE_URL,
    linkBaseURL: env.AUTH_APP_URL,
    appURL: env.APP_URL,
    trustedOrigins: env.TRUSTED_ORIGINS,
    // The Origin and callback URL checks never depend on NODE_ENV or TEST.
    alwaysCheckOrigin: true,
    cookieSameSite: env.AUTH_COOKIE_SAME_SITE,
    enabledSocialAuth: env.ENABLED_SOCIAL_AUTH,
    enablePasswordAuth: env.ENABLE_PASSWORD_AUTH,
    enableMagicLinkAuth: env.ENABLE_MAGIC_LINK_AUTH,
    disableSignUp: env.DISABLE_SIGN_UP,
    membershipLimit: env.REFREF_TEAM_MEMBER_LIMIT,
    invitationLimit: env.REFREF_PENDING_INVITE_LIMIT,
    google:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            clientId: env.GOOGLE_CLIENT_ID,
            clientSecret: env.GOOGLE_CLIENT_SECRET,
          }
        : undefined,
  };
}
