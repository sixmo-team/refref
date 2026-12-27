import {
  betterAuth,
  type Auth as BetterAuthInstance,
  type BetterAuthOptions,
  type DBFieldAttribute,
} from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
  addOAuthServerContext,
  getOAuthState,
} from "better-auth/api";
import { apiKey } from "@better-auth/api-key";
import { createAccessControl } from "better-auth/plugins/access";
import {
  adminAc,
  defaultRoles,
  defaultStatements,
} from "better-auth/plugins/organization/access";
import {
  magicLink,
  organization,
  type DefaultOrganizationPlugin,
  type OrganizationOptions,
} from "better-auth/plugins";
import {
  isValidWorkspaceSlug,
  readableWorkspaceSlug,
} from "./workspace-slug.js";

/** How many random slugs a personal Workspace tries before sign-up fails. */
const slugAttempts = 5;

// RefRef issues single-role invitations. Only an owner can manage an
// ownership grant, including legacy comma-separated roles.
export const adminInvitationRoles = ["admin", "member"] as const;

// Session-mutating and identity-bearing BA actions. Sign-out, verification,
// recovery and the initial creation by BA have their own authentication rules.
const personalActions = new Set([
  "/update-user", "/change-password", "/set-password", "/verify-password", "/change-email",
  "/delete-user", "/delete-user/callback", "/list-accounts", "/link-social", "/unlink-account",
  "/get-access-token", "/refresh-token", "/account-info", "/list-sessions", "/revoke-session",
  "/revoke-sessions", "/revoke-other-sessions",
]);

/**
 * Whether creating a Workspace failed because its slug is taken: Better
 * Auth's own check, or the unique index under a race.
 */
const isSlugTaken = (error: unknown) => {
  const text = JSON.stringify(error, Object.getOwnPropertyNames(error ?? {}));
  return /ORGANIZATION_ALREADY_EXISTS|already exists|23505/i.test(text);
};
import {
  renderEmailVerificationEmail,
  renderInvitationEmail,
  renderMagicLinkEmail,
  renderPasswordResetEmail,
} from "@refref/email-templates";
import { partnerInstalled, partnerSchema, schema as coredbSchema, verifiedPerson, type DBType } from "@refref/coredb";
import { isConsoleSignup } from "./admission.js";
import { mayEditMember, singleRole } from "./member-role.js";
import { createId, type EntityType } from "@refref/id";
import {
  defaultWorkspaceName,
  checkedCallback,
  checkedResetReturn,
  safeProfileImage,
  originSchema,
  maxApiKeyDays,
  maxApiKeyNameLength,
  projectEnvironments,
  type ProjectEnvironment,
} from "@refref/types";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { mailName, mailTasks, type EmailSender } from "./mail.js";
export type { Email, EmailSender } from "./mail.js";

// Better Auth passes its default model name. RefRef stores `organization` as
// `workspace` and `member` as `workspaceMember`.
const betterAuthEntityTypes: Record<string, EntityType> = {
  user: "user",
  session: "session",
  account: "account",
  verification: "verification",
  rateLimit: "rateLimit",
  organization: "workspace",
  member: "workspaceMember",
  invitation: "invitation",
  apikey: "apikey",
};

// Better Auth rows get prefixed `@refref/id` IDs, as other RefRef rows do. A
// model without an entity type fails instead of storing an unprefixed ID.
function generateBetterAuthId({ model }: { model: string }): string {
  const entityType = betterAuthEntityTypes[model];
  if (!entityType) {
    throw new Error(`No @refref/id entity type for Better Auth model ${model}`);
  }
  return createId(entityType);
}

// Admins manage Workspace-owned API keys. Owners already have every API
// key action as Better Auth's creator role.
const apiKeyActions = ["create", "read", "update", "delete"] as const;
const ac = createAccessControl({
  ...defaultStatements,
  apiKey: apiKeyActions,
});
const roles = {
  ...defaultRoles,
  admin: ac.newRole({ ...adminAc.statements, apiKey: [...apiKeyActions] }),
};

/**
 * A key reaches the Projects of one environment. The key's environment is
 * the key configuration that created it (`apikey.config_id`), which Better
 * Auth never changes. Each create names `configId`; the create hook below
 * refuses any other value. The `default` configuration only lets
 * `verifyApiKey` find a key without a `configId`; `apikey_config_id_check`
 * keeps it from owning a key.
 */
const apiKeyConfiguration = {
  references: "organization",
  // The issuer writes partner grants; browser creates and scope edits are refused below.
  enableMetadata: true,
  maximumNameLength: maxApiKeyNameLength,
  keyExpiration: { maxExpiresIn: maxApiKeyDays },
  // No per-key rate limit: the Better Auth default of 10 requests a day
  // would reject a busy key as invalid.
  rateLimit: { enabled: false },
} as const;
const apiKeyConfigurations = [
  { ...apiKeyConfiguration, configId: "default" },
  ...projectEnvironments.map((environment) => ({
    ...apiKeyConfiguration,
    configId: environment,
    defaultPrefix: `refref_${environment}_`,
  })),
];

/**
 * The Workspace that the user made active last. At a new sign-in, the
 * webapp opens it. The session user carries it. Only the session update
 * hook of `getAuth` writes it: a client cannot set it at sign-up or with
 * `update-user`.
 */
const userAdditionalFields = {
  lastActiveOrganizationId: { type: "string", required: false, input: false },
} as const satisfies Record<string, DBFieldAttribute>;

/** The environment of a key's `configId`, or undefined for any other value. */
export function apiKeyEnvironment(
  configId: unknown,
): ProjectEnvironment | undefined {
  return projectEnvironments.find((environment) => environment === configId);
}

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

/** An environment flag: `true` or `false`. */
export const flag = (fallback: "true" | "false") =>
  z
    .enum(["true", "false"])
    .default(fallback)
    .transform((value) => value === "true");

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
      ENABLE_PASSWORD_AUTH: flag("true"),
      ENABLE_MAGIC_LINK_AUTH: flag("false"),
      DISABLE_SIGN_UP: flag("false"),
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
export interface AuthEnv {
  /** The Better Auth `baseURL`: core. */
  CORE_URL: string;
  /** The auth app, the base of email links. */
  AUTH_APP_URL: string;
  /** The webapp, a default trusted origin. */
  APP_URL: string;
  TRUSTED_ORIGINS: string[];
  AUTH_COOKIE_SAME_SITE: "lax" | "none";
  ENABLE_PASSWORD_AUTH: boolean;
  ENABLE_MAGIC_LINK_AUTH: boolean;
  DISABLE_SIGN_UP: boolean;
  REFREF_TEAM_MEMBER_LIMIT: number;
  REFREF_PENDING_INVITE_LIMIT: number;
  ENABLED_SOCIAL_AUTH: string[];
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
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

type RefRefOrganizationOptions = Omit<
  OrganizationOptions,
  "schema" | "ac" | "roles"
> & {
  ac: typeof ac;
  roles: typeof roles;
  schema: {
    organization: { modelName: "workspace" };
    session: {
      modelName: "session";
      fields: { activeOrganizationId: "activeOrganizationId" };
    };
    member: {
      modelName: "workspaceMember";
      fields: { organizationId: "workspaceId" };
    };
    invitation: {
      modelName: "invitation";
      fields: { organizationId: "organizationId" };
    };
  };
};

type RefRefAuthOptions = Omit<BetterAuthOptions, "plugins" | "user"> & {
  user: NonNullable<BetterAuthOptions["user"]> & {
    additionalFields: typeof userAdditionalFields;
  };
  plugins: [
    DefaultOrganizationPlugin<RefRefOrganizationOptions>,
    ReturnType<typeof apiKey>,
    ...ReturnType<typeof magicLink>[],
  ];
};

export type Auth = BetterAuthInstance<RefRefAuthOptions> & {
  /** Finish outstanding account mail before closing the database. */
  drainMail(): Promise<void>;
  enablePersonalWorkspace(userId: string): Promise<void>;
  ensureDefaultOrganization(userId: string): Promise<void>;
  editWorkspaceMember(userId: string, workspaceId: string, memberId: string,
    role: "member" | "admin" | "owner" | null): Promise<"changed" | "forbidden" | "not_member" | "last_owner">;
  /**
   * The member leaves a Workspace, with the cleanup of a removal. See
   * `leaveWorkspace` in `getAuth`.
   */
  leaveWorkspace(userId: string, workspaceId: string): Promise<LeaveResult>;
};

/**
 * The result of `leaveWorkspace`: the Workspace that the user's sessions
 * move to, or why the user did not leave.
 */
export type LeaveResult =
  | { status: "left"; workspaceId: string | null }
  | { status: "last_owner" }
  | { status: "not_member" };

// Only native-only installations predate the admission ledger. In an upgraded
// database, absent admission MUST NOT recreate an owner after a portal login.
export async function canProvision(db: Pick<DBType, "select" | "execute">, userId: string): Promise<boolean> {
  if (!(await partnerInstalled(db))) return true;
  const { consoleAdmission } = partnerSchema;
  const [row] = await db.select({ enabled: consoleAdmission.enabled }).from(consoleAdmission)
    .where(eq(consoleAdmission.userId, userId));
  return row?.enabled === true;
}
/**
 * Creates a Better Auth instance with the provided configuration
 */
export function getAuth(config: AuthConfig): Auth {
  const {
    baseURL,
    linkBaseURL,
    cookieSameSite = "lax",
    sendEmail,
    db,
    schema,
    enabledSocialAuth,
    enablePasswordAuth,
    enableMagicLinkAuth = false,
    disableSignUp = false,
    google,
    logger,
    trustedOrigins,
    alwaysCheckOrigin = false,
    membershipLimit = 100,
    invitationLimit = 100,
  } = config;

  const record = config.recordDiagnostic;
  function diagnostic(event: Parameters<NonNullable<AuthConfig["recordDiagnostic"]>>[0]) {
    // An optional receiver, including a failed async implementation, cannot
    // change the outcome of an authentication or membership operation.
    if (!record) return;
    void Promise.resolve().then(() => record(event)).catch(() => {
      logger?.error("Local diagnostics unavailable");
    });
  }
  const returns = { trustedOrigins, appURL: config.appURL ?? "" };
  if (!Number.isSafeInteger(membershipLimit) || membershipLimit <= 0)
    throw new Error("Invalid membership limit");
  if (!Number.isSafeInteger(invitationLimit) || invitationLimit <= 0)
    throw new Error("Invalid invitation limit");
  const hasMembership = async (
    database: Pick<DBType, "select">,
    userId: string,
  ) =>
    (
      await database
        .select({ id: schema.workspaceMember.id })
        .from(schema.workspaceMember)
        .where(eq(schema.workspaceMember.userId, userId))
        .limit(1)
    ).length > 0;

  // One creation at a time in this process. A creation holds a connection for
  // the lock and needs another for its writes. Concurrent creations could
  // otherwise hold every pooled connection and wait forever.
  let creations: Promise<unknown> = Promise.resolve();
  function queued<A>(work: () => Promise<A>): Promise<A> {
    const result = creations.then(work);
    creations = result.catch(() => undefined);
    return result;
  }

  // The lock serializes the Workspace creations of one user in every process.
  // `createOrganization` writes through the Better Auth adapter on other
  // connections, so the lock stays held until the creation returns.
  const lockUser = (tx: Pick<DBType, "execute">, userId: string) =>
    tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`default-organization:${userId}`}, 0))`,
    );

  const userNames = async (tx: Pick<DBType, "select">, userId: string) => {
    const [user] = await tx
      .select({ name: schema.user.name, email: schema.user.email })
      .from(schema.user)
      .where(eq(schema.user.id, userId));
    if (!user) throw new Error(`No user ${userId}`);
    return user;
  };

  // The Organization API applies the plugin's hooks and defaults. A server
  // call without headers acts for `userId`. The slug reads as the user's
  // name; its random suffix keeps it unique. A taken slug gets a new random
  // suffix, a few times at most.
  async function createOwnedWorkspace(
    userId: string,
    user: { name: string; email: string },
  ) {
    const create = () =>
      auth.api.createOrganization({
        body: {
          name: defaultWorkspaceName(user),
          slug: readableWorkspaceSlug(
            user.name.trim() || user.email.split("@")[0] || "workspace",
          ),
          userId,
        },
      });
    let organization: Awaited<ReturnType<typeof create>> | undefined;
    for (let attempt = 1; !organization; attempt++) {
      try {
        organization = await create();
      } catch (error) {
        if (attempt >= slugAttempts || !isSlugTaken(error)) throw error;
      }
    }
    return organization;
  }

  /**
   * Gives the user a personal Workspace, with the user as owner, when the
   * user has no `workspaceMember` row. Idempotent.
   */
  async function ensureDefaultOrganization(userId: string): Promise<void> {
    if (await hasMembership(db, userId)) return;
    return queued(() =>
      db.transaction(async (tx) => {
        await lockUser(tx, userId);
        if (!(await canProvision(tx, userId)) || await hasMembership(tx, userId)) return;
        const user = await userNames(tx, userId);
        const organization = await createOwnedWorkspace(userId, user);
        logger?.info("Created a personal Workspace", {
          userId,
          workspaceId: organization.id,
        });
      }),
    );
  }

  async function enablePersonalWorkspace(userId: string) {
    if (!(await verifiedPerson(db, userId)))
      throw new APIError("FORBIDDEN", { message: "Verified person required." });
    if (await partnerInstalled(db)) {
      const { consoleAdmission } = partnerSchema;
      await db.insert(consoleAdmission).values({ userId, enabled: true })
        .onConflictDoUpdate({ target: consoleAdmission.userId, set: { enabled: true } });
    }
    await ensureDefaultOrganization(userId);
  }
  /**
   * The cleanup after the member `userId` left, or was removed from, the
   * Workspace `workspaceId`: the move of each session of the user with that
   * Workspace active, and of the last-used Workspace, to the user's own
   * Workspace: the oldest one that the user owns, else the oldest
   * membership. Without personal admission, the last leave clears both IDs.
   */
  async function memberGone(userId: string, workspaceId: string) {
    const { workspaceMember, session, user } = schema;
    const ownWorkspace = async () => {
      const [own] = await db
        .select({ workspaceId: workspaceMember.workspaceId })
        .from(workspaceMember)
        .where(eq(workspaceMember.userId, userId))
        .orderBy(
          sql`${workspaceMember.role} = 'owner' desc`,
          asc(workspaceMember.createdAt),
          asc(workspaceMember.id),
        )
        .limit(1);
      return own?.workspaceId;
    };
    let own = await ownWorkspace();
    if (!own) {
      await ensureDefaultOrganization(userId);
      own = await ownWorkspace();
    }
    const destination = own ?? null;
    await Promise.all([
      db
        .update(session)
        .set({ activeOrganizationId: destination })
        .where(
          and(
            eq(session.userId, userId),
            eq(session.activeOrganizationId, workspaceId),
          ),
        ),
      db
        .update(user)
        .set({ lastActiveOrganizationId: destination })
        .where(
          and(
            eq(user.id, userId),
            eq(user.lastActiveOrganizationId, workspaceId),
          ),
        ),
    ]);
    return destination;
  }

  type WorkspaceTx = Parameters<Parameters<DBType["transaction"]>[0]>[0];

  // Every ownership change takes this lock before checking the actor, target
  // and remaining owners. BA's public split read/write endpoints are disabled.
  async function lockWorkspace(tx: WorkspaceTx, workspaceId: string) {
    await tx.select({ id: schema.workspace.id }).from(schema.workspace)
      .where(eq(schema.workspace.id, workspaceId)).for("update");
  }

  async function lastOwner(tx: WorkspaceTx, workspaceId: string) {
    const { workspaceMember } = schema;
    return (await tx.$count(workspaceMember, and(eq(workspaceMember.workspaceId, workspaceId),
      eq(workspaceMember.role, "owner")))) === 1;
  }

  const editWorkspaceMember: Auth["editWorkspaceMember"] = async (userId, workspaceId, memberId, role) => {
    const member = schema.workspaceMember;
    const result = await db.transaction(async tx => {
      await lockWorkspace(tx, workspaceId);
      const scope = eq(member.workspaceId, workspaceId);
      const [actor] = await tx.select({ role: member.role }).from(member)
        .where(and(scope, eq(member.userId, userId)));
      if (!actor) return "not_member" as const;
      if (!(await verifiedPerson(tx, userId)) || (actor.role !== "admin" && actor.role !== "owner"))
        return "forbidden" as const;
      const target = and(scope, eq(member.id, memberId));
      const [entry] = await tx.select({ userId: member.userId, role: member.role }).from(member).where(target);
      if (!entry) return "not_member" as const;
      if (!mayEditMember(actor.role, entry.role, role, entry.userId === userId)) return "forbidden" as const;
      if (entry.role === "owner" && role !== "owner" && await lastOwner(tx, workspaceId)) return "last_owner" as const;
      if (role === null) await tx.delete(member).where(target);
      else await tx.update(member).set({ role }).where(target);
      return { userId: entry.userId };
    });
    if (typeof result === "string") return result;
    if (role === null) await memberGone(result.userId, workspaceId);
    return "changed";
  };
  /**
   * The member `userId` leaves the Workspace `workspaceId` with the cleanup
   * of a removal (`memberGone`). It refuses the last owner. The lock of the
   * Workspace row serializes the leaves of one Workspace, so two owners
   * cannot both leave.
   */
  async function leaveWorkspace(
    userId: string,
    workspaceId: string,
  ): Promise<LeaveResult> {
    const { workspaceMember } = schema;
    const left = await db.transaction(async (tx) => {
      await lockWorkspace(tx, workspaceId);
      const ofWorkspace = eq(workspaceMember.workspaceId, workspaceId);
      const [member] = await tx
        .select({ role: workspaceMember.role })
        .from(workspaceMember)
        .where(and(ofWorkspace, eq(workspaceMember.userId, userId)));
      if (!member) return "not_member";
      if (member.role === "owner" && await lastOwner(tx, workspaceId)) return "last_owner";
      await tx
        .delete(workspaceMember)
        .where(and(ofWorkspace, eq(workspaceMember.userId, userId)));
      return "left";
    });
    if (left !== "left") return { status: left };
    const next = await memberGone(userId, workspaceId);
    logger?.info("A member left a Workspace", {
      userId,
      workspaceId,
      nextWorkspaceId: next,
    });
    return { status: "left", workspaceId: next };
  }

  /** `ensureDefaultOrganization` that only logs a failure. */
  async function repairDefaultOrganization(userId: string, when: string) {
    try {
      await ensureDefaultOrganization(userId);
    } catch {
      logger?.error(`Failed to repair the personal Workspace at ${when}`, {
        userId,
      });
    }
  }

  // The social providers object of the enabled providers.
  const socialProviders = enabledSocialAuth.reduce(
    (acc, provider) => {
      if (provider === "google" && google) {
        return {
          ...acc,
          google: {
            clientId: google.clientId,
            clientSecret: google.clientSecret,
            disableSignUp,
            // Do not store an external tracking URL as a person's avatar.
            mapProfileToUser: () => ({ image: null }),
          },
        };
      }
      // Add more providers here as needed (github, etc.)
      return acc;
    },
    {} as Record<string, { clientId: string; clientSecret: string; disableSignUp: boolean }>,
  );

  const { handler, enqueue, drainMail } = mailTasks(sendEmail, (message) =>
    logger?.error(message),
  );
  const instance = betterAuth({
    baseURL,
    telemetry: { enabled: false },
    logger: {
      level: "warn",
      log: (level) => logger?.error("Authentication diagnostic", { level }),
    },
    socialProviders,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        ...schema,
      },
    }),
    emailAndPassword: {
      enabled: enablePasswordAuth,
      disableSignUp,
      // A password account signs in only with a verified email. Sign-up
      // answers without a session and sends the verification mail; a sign-in
      // with an unverified email answers 403 and sends it again.
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      // The link opens the reset page of the auth app, which sends the token
      // with the new password to core. The `url` of Better Auth is on core.
      // The reset routes do not check `enabled`, and a reset gives a password
      // also to a user without one, so reset is off with password sign-in.
      sendResetPassword: enablePasswordAuth
        ? async ({ user, token, url }) => {
            const callback = new URL(url).searchParams.get("callbackURL");
            const target = callback ? checkedResetReturn(callback, returns, linkBaseURL) : `${linkBaseURL}/reset-password`;
            if (!target) throw new APIError("BAD_REQUEST", { message: "Invalid reset destination." });
            const reset = new URL(target);
            // The UI's authAppReturnPath accepts Auth pages as local paths.
            // Passing the absolute Auth URL would wrap it as a Console return.
            const next = reset.searchParams.get("redirectTo");
            if (next?.startsWith(`${linkBaseURL}/`))
              reset.searchParams.set("redirectTo", next.slice(linkBaseURL.length));
            reset.searchParams.set("token", token);
            const link = reset.href;
            enqueue("password reset", user.email, "Reset your RefRef password", link, renderPasswordResetEmail);
          }
        : undefined,
    },
    // Change email sends a verification mail to the new address. The link
    // opens the verification page of the auth app, which sends the token to
    // core. Without `sendChangeEmailConfirmation`, the old address gets no
    // mail.
    user: {
      changeEmail: { enabled: true },
      additionalFields: userAdditionalFields,
    },
    // The link opens the verification page of the auth app, which sends the
    // token to core and then opens `callbackURL`, the page that the sign-up,
    // or the request to send the mail again, named. A Google account arrives
    // verified and gets no mail.
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url, token }) => {
        const link = new URL(`${linkBaseURL}/verify-email`);
        link.searchParams.set("token", token);
        const callbackURL = new URL(url).searchParams.get("callbackURL");
        if (callbackURL && callbackURL !== "/") {
          const checked = checkedCallback(callbackURL, returns, linkBaseURL);
          if (!checked) throw new APIError("BAD_REQUEST", { message: "Invalid verification destination." });
          link.searchParams.set("callbackURL", checked);
        }
        enqueue(
          "email verification",
          user.email,
          "Confirm your email address for RefRef",
          link.toString(),
          renderEmailVerificationEmail,
        );
      },
    },
    // Better Auth limits only in production. The counts are in the
    // `rate_limit` table, so every core instance shares them. One
    // verification mail for each client IP a minute; the auth app and the
    // Console wait as long.
    rateLimit: {
      storage: "database",
      customRules: {
        "/send-verification-email": { window: 60, max: 1 },
        "/sign-in/magic-link": { window: 60, max: 1 },
        // Each page of each app reads the session: no count for it.
        "/get-session": false,
      },
    },
    trustedOrigins,
    // Better Auth 1.7.15 runs no `afterRemoveMember` hook for
    // `/organization/leave`, so a member who left would keep sessions on
    // that Workspace. Core's `workspace.leave` route runs `leaveWorkspace`
    // instead.
    disabledPaths: ["/organization/leave", "/organization/update-member-role", "/organization/remove-member"],
    // A failed social sign-in returns to the callback page of the auth app,
    // not to the error page of core.
    // Prevent better-call's last-resort console.error from printing provider
    // errors and SQL parameters. Typed API errors retain their HTTP mapping.
    onAPIError: { errorURL: `${linkBaseURL}/callback`, throw: true },
    advanced: {
      // Other Better Auth services can share the host. Never consume their default cookie.
      cookiePrefix: "refref",
      backgroundTasks: { handler },
      database: { generateId: generateBetterAuthId },
      defaultCookieAttributes:
        cookieSameSite === "none"
          ? { sameSite: "none", secure: true }
          : undefined,
      ...(alwaysCheckOrigin
        ? { disableOriginCheck: false, disableCSRFCheck: false }
        : {}),
    },
    plugins: [
      organization({
        ac,
        roles,
        // A Project blocks the deletion of its Workspace, and the Better
        // Auth delete is not atomic. This rejects it before any change.
        disableOrganizationDeletion: true,
        allowUserToCreateOrganization: (user) => canProvision(db, user.id),
        // Only a verified email accepts, rejects, or reads an invitation.
        // Sign-up verifies the email, so the invited address is proven
        // before it joins.
        requireEmailVerificationOnInvitation: true,
        // A numeric membershipLimit also caps the adapter's user lookup
        // for existing members. Lowering admission must not break those reads.
        membershipLimit: () => membershipLimit,
        invitationLimit,
        invitationExpiresIn: 48 * 60 * 60,
        // The slug names the Workspace in no URL, and it does not change
        // after creation.
        organizationHooks: {
          async beforeCreateInvitation({ organization }) {
            // BA filters expiry after its bounded read. Resends update the
            // existing invitation before this hook; they consume no new seat.
            const { invitation } = schema;
            const pending = await db.$count(invitation, and(
              eq(invitation.organizationId, organization.id), eq(invitation.status, "pending"),
              sql`${invitation.expiresAt} > now()`,
            ));
            if (pending >= invitationLimit)
              throw new APIError("FORBIDDEN", { code: "INVITATION_LIMIT_REACHED", message: "Workspace invitation limit reached." });
          },
          async beforeCancelInvitation({ invitation, cancelledBy, organization }) {
            if (invitation.status !== "pending" || invitation.expiresAt <= new Date())
              throw new APIError("BAD_REQUEST", { message: "Invitation is no longer pending." });
            // BA checked cancellation permission, but not the invited role.
            if (adminInvitationRoles.some(role => role === invitation.role)) return;
            const member = schema.workspaceMember;
            const owner = await db.query.workspaceMember.findFirst({
              columns: { id: true },
              where: and(eq(member.workspaceId, organization.id), eq(member.userId, cancelledBy.id),
                eq(member.role, "owner")),
            });
            if (!owner) throw new APIError("FORBIDDEN", { message: "Workspace owner required." });
          },
          beforeCreateOrganization: async ({ organization }) => {
            if (organization.logo != null && !safeProfileImage(organization.logo))
              throw new APIError("BAD_REQUEST", { message: "Invalid Workspace logo." });
            const { slug } = organization;
            if (slug !== undefined && !isValidWorkspaceSlug(slug))
              throw new APIError("BAD_REQUEST", {
                message:
                  "A Workspace slug uses lowercase letters, digits, and single hyphens.",
              });
          },
          beforeUpdateOrganization: async ({ organization }) => {
            if (organization.logo != null && !safeProfileImage(organization.logo))
              throw new APIError("BAD_REQUEST", { message: "Invalid Workspace logo." });
            if (organization.slug !== undefined)
              throw new APIError("BAD_REQUEST", {
                message: "A Workspace slug does not change after creation.",
              });
          },
          // A removal also moves the sessions of the removed user. Better
          // Auth deleted the row already, so a failure only logs: the
          // Workspace list and the next session creation repair the user.
          afterRemoveMember: async ({ member, organization }) => {
            try {
              await memberGone(member.userId, organization.id);
            } catch {
              logger?.error("Failed to clean up after a member removal", {
                userId: member.userId,
                workspaceId: organization.id,
              });
            }
          },
        },
        schema: {
          organization: {
            modelName: "workspace",
          },
          session: {
            modelName: "session",
            fields: {
              activeOrganizationId: "activeOrganizationId",
            },
          },
          member: {
            modelName: "workspaceMember",
            fields: {
              organizationId: "workspaceId",
            },
          },
          invitation: {
            modelName: "invitation",
            fields: {
              organizationId: "organizationId",
            },
          },
        },
        async sendInvitationEmail({
          id,
          email,
          role,
          inviter,
          organization,
        }: Parameters<
          NonNullable<OrganizationOptions["sendInvitationEmail"]>
        >[0]) {
          // A fragment never reaches the gateway. The browser consumes this
          // display hint once; only Better Auth verifies the actual recipient.
          const inviteLink = `${linkBaseURL}/accept-invitation/${id}#email=${encodeURIComponent(email)}`;
          const workspaceName = mailName(organization.name);
          enqueue("invitation", email, `Join ${workspaceName} on RefRef`, inviteLink, () =>
            renderInvitationEmail({
              workspaceName,
              role,
              inviterName: mailName(inviter.user.name),
              inviterEmail: inviter.user.email,
              inviteLink,
            }),
          );
        },
      }),
      apiKey(apiKeyConfigurations),
      ...(enableMagicLinkAuth ? [magicLink({
        disableSignUp,
        storeToken: "hashed",
        // Verification and consumption remain atomic in Better Auth. Never
        // put the one-time token in application logs or a client-side route.
        async sendMagicLink({ email, url }) {
          const link = new URL(url);
          if (link.searchParams.get("callbackURL") === "/")
            link.searchParams.set("callbackURL", `${linkBaseURL}/callback`);
          enqueue("magic link", email, "Sign in to RefRef", link.href, renderMagicLinkEmail);
        },
      })] : []),
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const query = ctx.request ? new URL(ctx.request.url).searchParams : undefined;
        // Better Auth merges a before-hook's returned context into the endpoint.
        // Validate and use the same canonical value in state, mail and redirects.
        const normalized: { body?: Record<string, string>; query?: Record<string, string> } = {};
        if (!enablePasswordAuth && (ctx.path === "/change-password" || ctx.path === "/reset-password"))
          throw new APIError("FORBIDDEN", { message: "Password sign-in is disabled." });
        if (ctx.path === "/update-user" || ctx.path === "/sign-up/email") {
          const image: unknown = ctx.body?.image;
          if (image != null && !safeProfileImage(image))
            throw new APIError("BAD_REQUEST", { message: "Invalid profile image." });
        }
        for (const key of ["callbackURL", "newUserCallbackURL", "errorCallbackURL", "redirectTo"] as const) {
          const body: unknown = ctx.body;
          const value = typeof body === "object" && body && Object.hasOwn(body, key)
            ? (body as Record<string, unknown>)[key] : undefined;
          const params = query?.getAll(key) ?? [];
          if (params.length + Number(value !== undefined) > 1)
            throw new APIError("BAD_REQUEST", { message: "Duplicate callback destination." });
          if (value === undefined && !params.length) continue;
          const target = value === undefined ? params[0] : value;
          const reset = (ctx.path === "/request-password-reset" && key === "redirectTo") ||
            (ctx.path.startsWith("/reset-password/") && key === "callbackURL");
          const safe = reset ? checkedResetReturn(target, returns, linkBaseURL) : checkedCallback(target, returns, linkBaseURL);
          if (!safe) throw new APIError("BAD_REQUEST", { message: "Invalid callback destination." });
          if (safe !== target) (normalized[value === undefined ? "query" : "body"] ??= {})[key] = safe;
        }
        // The BA UI submits single-choice roles as a one-item array. BA itself
        // accepts mixed roles, which a RefRef Workspace cannot represent.
        if (ctx.path === "/organization/invite-member" && !singleRole(ctx.body?.role))
          throw new APIError("BAD_REQUEST", { message: "Choose one Workspace role." });
        if (ctx.path === "/sign-in/social") {
          const target = ctx.body?.newUserCallbackURL ?? ctx.body?.callbackURL;
          await addOAuthServerContext({ consoleSignup: isConsoleSignup(target, returns, linkBaseURL) });
        }
        // The hook runs before Better Auth validates the body, which can be absent.
        const body: unknown = ctx.body;
        const configId =
          typeof body === "object" && body !== null && "configId" in body
            ? body.configId
            : undefined;
        // A key has permissions, which Better Auth accepts only from the
        // server. So the Console creates keys through core.
        if (ctx.path === "/api-key/create" && ctx.request)
          throw new APIError("BAD_REQUEST", {
            message: "Create API keys in the RefRef Console.",
          });
        if (ctx.path === "/api-key/update" && ctx.request && typeof body === "object" && body !== null &&
            ("metadata" in body || "permissions" in body))
          throw new APIError("BAD_REQUEST", { message: "API key scope cannot be changed." });
        if (ctx.path.startsWith("/organization/") || ctx.path.startsWith("/api-key/") || personalActions.has(ctx.path)) {
          const session = await getSessionFromCtx(ctx);
          if (session) {
            if (!(await verifiedPerson(db, session.user.id)))
              throw new APIError("FORBIDDEN", { message: "Verified person required." });
            if (ctx.path === "/organization/list") await repairDefaultOrganization(session.user.id, "Workspace list");
          }
        }
        if (ctx.path === "/api-key/create" && !apiKeyEnvironment(configId))
          throw new APIError("BAD_REQUEST", {
            message:
              'Choose the key environment: configId "sandbox" or "live".',
          });
        if (normalized.query || normalized.body) return { context: normalized };
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async () => {
            if (disableSignUp)
              throw new APIError("FORBIDDEN", { message: "Registration is closed." });
          },
          after: async (user, ctx) => {
            // Only account creation establishes this preference. An existing
            // person following a join or Console link keeps the original choice.
            if (await partnerInstalled(db)) {
              let enabled = false;
              if (ctx?.path === "/sign-up/email") {
                enabled = isConsoleSignup(ctx.body?.callbackURL ?? "/callback", returns, linkBaseURL);
              } else if (ctx?.path === "/magic-link/verify") {
                enabled = isConsoleSignup(ctx.query?.newUserCallbackURL ?? ctx.query?.callbackURL, returns, linkBaseURL);
              } else if (ctx?.path?.startsWith("/callback/")) {
                enabled = (await getOAuthState())?.serverContext?.consoleSignup === true;
              }
              await db.insert(partnerSchema.consoleAdmission).values({ userId: user.id, enabled }).onConflictDoNothing();
            }
            // Better Auth runs this hook after the user row commits. A failure
            // fails the sign-up; the next session creation repairs the user.
            try {
              await ensureDefaultOrganization(user.id);
            } catch (error) {
              logger?.error(
                "Failed to create a personal Workspace at sign-up",
                { userId: user.id },
              );
              throw error;
            }
            if (record && ctx?.request) diagnostic({ type: "user_sign_up" });
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            if (!(await verifiedPerson(db, session.userId)))
              throw new APIError("FORBIDDEN", { message: "Verified person required." });
          },
          // The repair for a failed sign-up, or for a user who left the last
          // Workspace. It never blocks sign-in.
          after: async (session, ctx) => {
            await repairDefaultOrganization(session.userId, "session creation");
            if (record && ctx?.request) diagnostic({ type: "session_created" });
          },
        },
        delete: {
          after: async (session, ctx) => {
            // Expiry, revocation and an already absent session aren't sign-outs.
            if (record && session?.id && ctx?.path === "/sign-out") diagnostic({ type: "sign_out" });
          },
        },
        update: {
          // The last-used Workspace follows each change of the active
          // Workspace through Better Auth: set-active (the Organization
          // switcher), accept-invitation, and create. These endpoints update
          // the session of the signed-in user in the context. Clearing the
          // active Workspace keeps the last one.
          before: async (data, context) => {
            const organizationId = data.activeOrganizationId;
            const session = context?.context.session;
            if (typeof organizationId !== "string" || !context || !session)
              return;
            await context.context.internalAdapter.updateUser(session.user.id, {
              lastActiveOrganizationId: organizationId,
            });
          },
          after: async (updated, ctx) => {
            if (!record || !ctx?.request) return;
            const previous = ctx.context.session?.session;
            const workspace = updated.activeOrganizationId;
            if (previous?.id === updated.id && typeof workspace === "string" &&
                previous.activeOrganizationId !== workspace)
              diagnostic({ type: "workspace_changed", workspace });
          },
        },
      },
    },
  }) as unknown as BetterAuthInstance<RefRefAuthOptions>;
  const handle = instance.handler;
  const auth: Auth = Object.assign(instance, {
    handler: async (request: Request) => {
      try {
        const response = await handle(request);
        // BA checks absolute destinations before the endpoint hook. Only URL
        // validation errors are bad input; an untrusted Origin stays forbidden.
        if (response.status !== 403 || !response.headers.get("content-type")?.includes("application/json"))
          return response;
        const body = await response.text();
        const { code } = JSON.parse(body);
        const invalidDestination = /^INVALID_(?:(?:ERROR_|NEW_USER_)?CALLBACK|REDIRECT)_URL$/.test(code);
        return new Response(body, { status: invalidDestination ? 400 : 403, headers: response.headers });
      } catch {
        logger?.error("Authentication request failed");
        return new Response(null, { status: 500, headers: { "cache-control": "no-store" } });
      }
    },
    drainMail,
    enablePersonalWorkspace,
    ensureDefaultOrganization,
    editWorkspaceMember,
    leaveWorkspace,
  });
  return auth;
}

// Export types
