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
import { isValidWorkspaceSlug } from "./workspace-slug.js";
import {
  renderEmailVerificationEmail,
  renderInvitationEmail,
  renderMagicLinkEmail,
  renderPasswordResetEmail,
} from "@refref/email-templates";
import { partnerInstalled, partnerSchema } from "@refref/coredb";
import { isConsoleSignup } from "./admission.js";
import type { AuthConfig } from "./config.js";
import { adminInvitationRoles, singleRole, type WorkspaceRole } from "./member-role.js";
import { canProvision, requireVerifiedPerson, workspaceOperations } from "./workspaces.js";
import { createId, type EntityType } from "@refref/id";
import {
  checkedCallback,
  checkedResetReturn,
  safeProfileImage,
  maxApiKeyDays,
  maxApiKeyNameLength,
  projectEnvironments,
  type ProjectEnvironment,
} from "@refref/types";
import { and, eq, sql } from "drizzle-orm";
import { mailName, mailTasks } from "./mail.js";

export { fromNodeHeaders } from "better-auth/node";
export { isAPIError } from "better-auth/api";
export { authConfigFromEnv, authEnvSchema, publicOriginSchema, type AuthConfig, type AuthEnv } from "./config.js";
export type { Email, EmailSender } from "./mail.js";
export { adminInvitationRoles, canProvision };
export { isWorkspaceManager } from "./member-role.js";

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

const organizationSchema = {
  organization: { modelName: "workspace" },
  session: { modelName: "session", fields: { activeOrganizationId: "activeOrganizationId" } },
  member: { modelName: "workspaceMember", fields: { organizationId: "workspaceId" } },
  invitation: { modelName: "invitation", fields: { organizationId: "organizationId" } },
} as const;

type RefRefOrganizationOptions = Omit<OrganizationOptions, "schema" | "ac" | "roles"> & {
  ac: typeof ac;
  roles: typeof roles;
  schema: typeof organizationSchema;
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
    role: WorkspaceRole | null): Promise<"changed" | "forbidden" | "not_member" | "last_owner">;
  /** The member leaves a Workspace, with the cleanup of a removal. */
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

function checkImage(value: unknown, message: string) {
  if (value != null && !safeProfileImage(value))
    throw new APIError("BAD_REQUEST", { message });
}

function profileName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 100)
    throw new APIError("BAD_REQUEST", { message: "Name must be 1–100 characters." });
  return name;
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

  const { handler, enqueue, drainMail } = mailTasks(sendEmail, (message) =>
    logger?.error(message),
  );
  const instance: BetterAuthInstance<RefRefAuthOptions> = betterAuth<RefRefAuthOptions>({
    baseURL,
    telemetry: { enabled: false },
    logger: {
      level: "warn",
      log: (level) => logger?.error("Authentication diagnostic", { level }),
    },
    socialProviders: google && enabledSocialAuth.includes("google") ? {
      google: {
        clientId: google.clientId,
        clientSecret: google.clientSecret,
        disableSignUp,
        // Override the provider's picture; never persist an external tracking URL.
        mapProfileToUser: () => ({ image: undefined }),
      },
    } : {},
    database: (options: BetterAuthOptions) => {
      const adapter = drizzleAdapter(db, { provider: "pg", schema })(options);
      const { findMany } = adapter;
      // BA filters expiry after LIMIT 100. An earlier expired invitation for
      // the same email must not hide a live one from duplicate checks/resend.
      adapter.findMany = (query) => {
        const { where } = query;
        if (query.model === "invitation" && where?.some(({ field, value, operator = "eq" }) =>
          field === "status" && operator === "eq" && value === "pending"))
          return findMany({ ...query, where: [...where, { field: "expiresAt", operator: "gt", value: new Date() }] });
        return findMany(query);
      };
      return adapter;
    },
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
    // BA leave skips afterRemoveMember, and its member endpoints do not
    // serialize ownership changes. Core uses the locked Workspace operations.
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
      organization<RefRefOrganizationOptions>({
        ac,
        roles,
        schema: organizationSchema,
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
              throw new APIError("FORBIDDEN", {
                code: codes.INVITATION_LIMIT_REACHED.code,
                message: "Workspace invitation limit reached.",
              });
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
            checkImage(organization.logo, "Invalid Workspace logo.");
            const { slug } = organization;
            if (slug !== undefined && !isValidWorkspaceSlug(slug))
              throw new APIError("BAD_REQUEST", {
                message:
                  "A Workspace slug uses lowercase letters, digits, and single hyphens.",
              });
          },
          beforeUpdateOrganization: async ({ organization }) => {
            checkImage(organization.logo, "Invalid Workspace logo.");
            if (organization.slug !== undefined)
              throw new APIError("BAD_REQUEST", {
                message: "A Workspace slug does not change after creation.",
              });
            if (organization.name !== undefined)
              return { data: { name: profileName(organization.name) } };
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
        async sendInvitationEmail({ id, email, role, inviter, invitation, organization }) {
          // Better Auth only extends expiresAt on resend, but opening the
          // invitation requires its inviter to still belong to the Workspace.
          if (invitation.inviterId !== inviter.user.id) {
            const ticket = schema.invitation, member = schema.workspaceMember;
            await db.update(ticket).set({ inviterId: inviter.user.id }).where(and(
              eq(ticket.id, id), eq(ticket.organizationId, organization.id), eq(ticket.status, "pending"),
              eq(ticket.inviterId, invitation.inviterId),
              sql`not exists (select 1 from ${member} where ${member.workspaceId} = ${organization.id}
                and ${member.userId} = ${invitation.inviterId})`,
            ));
          }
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
        // The hook runs before BA validates the body, which can be absent.
        const body: Record<string, unknown> | undefined =
          ctx.body && typeof ctx.body === "object" ? ctx.body : undefined;
        const query = ctx.request?.url.includes("?") ? new URL(ctx.request.url).searchParams : undefined;
        // Better Auth merges a before-hook's returned context into the endpoint.
        // Validate and use the same canonical value in state, mail and redirects.
        const normalized: { body?: Record<string, string>; query?: Record<string, string> } = {};
        if (!enablePasswordAuth && (ctx.path === api.changePassword.path || ctx.path === api.resetPassword.path))
          throw new APIError("FORBIDDEN", { message: "Password sign-in is disabled." });
        if (ctx.path === api.updateUser.path && body?.name !== undefined) {
          const name = profileName(body.name);
          if (name !== body.name) normalized.body = { name };
        }
        if (ctx.path === api.updateUser.path || ctx.path === api.signUpEmail.path)
          checkImage(body?.image, "Invalid profile image.");
        for (const key of ["callbackURL", "newUserCallbackURL", "errorCallbackURL", "redirectTo"] as const) {
          const value = body && Object.hasOwn(body, key) ? body[key] : undefined;
          const params = query?.getAll(key);
          if (params?.length && (params.length > 1 || value !== undefined))
            throw new APIError("BAD_REQUEST", { message: "Duplicate callback destination." });
          const target = value === undefined ? params?.[0] : value;
          if (target === undefined) continue;
          const reset = (ctx.path === api.requestPasswordReset.path && key === "redirectTo") ||
            (ctx.path === api.requestPasswordResetCallback.path && key === "callbackURL");
          const safe = reset ? checkedResetReturn(target, returns, linkBaseURL) : checkedCallback(target, returns, linkBaseURL);
          if (!safe) throw new APIError("BAD_REQUEST", { message: "Invalid callback destination." });
          if (safe !== target) (normalized[value === undefined ? "query" : "body"] ??= {})[key] = safe;
        }
        // The BA UI submits single-choice roles as a one-item array. BA itself
        // accepts mixed roles, which a RefRef Workspace cannot represent.
        if (ctx.path === api.createInvitation.path && !singleRole(body?.role))
          throw new APIError("BAD_REQUEST", { message: "Choose one Workspace role." });
        if (ctx.path === api.signInSocial.path) {
          const target = body?.newUserCallbackURL ?? body?.callbackURL;
          await addOAuthServerContext({ consoleSignup: isConsoleSignup(target, returns, linkBaseURL) });
        }
        // A key has permissions, which Better Auth accepts only from the
        // server. So the Console creates keys through core.
        if (ctx.path === api.createApiKey.path && ctx.request)
          throw new APIError("BAD_REQUEST", {
            message: "Create API keys in the RefRef Console.",
          });
        if (ctx.path === api.updateApiKey.path && ctx.request && body &&
            ("metadata" in body || "permissions" in body))
          throw new APIError("BAD_REQUEST", { message: "API key scope cannot be changed." });
        if (ctx.path.startsWith("/organization/") || ctx.path.startsWith("/api-key/") || personalActions.has(ctx.path)) {
          const session = await getSessionFromCtx(ctx);
          if (session) {
            await requireVerifiedPerson(db, session.user.id);
            if (ctx.path === api.listOrganizations.path) await repairDefaultOrganization(session.user.id, "Workspace list");
          }
        }
        if (ctx.path === api.createApiKey.path && !apiKeyEnvironment(body?.configId))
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
              if (ctx?.path === api.signUpEmail.path) {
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
              await workspaces.ensureDefaultOrganization(user.id);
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
          before: (session) => requireVerifiedPerson(db, session.userId),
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
            if (record && session?.id && ctx?.path === api.signOut.path) diagnostic({ type: "sign_out" });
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
  });
  const { memberGone, repairDefaultOrganization, ...workspaces } = workspaceOperations(config, instance);
  const { api, $ERROR_CODES: codes, handler: handle } = instance;
  // Session mutations and identity-bearing actions. Sign-out, verification
  // and recovery have their own rules. setPassword is server-only and pathless.
  const personalActions = new Set<string>([
    api.updateUser.path, api.changePassword.path, api.verifyPassword.path, api.changeEmail.path,
    api.deleteUser.path, api.deleteUserCallback.path, api.listUserAccounts.path, api.linkSocialAccount.path,
    api.unlinkAccount.path, api.getAccessToken.path, api.refreshToken.path, api.accountInfo.path,
    api.listSessions.path, api.revokeSession.path, api.revokeSessions.path, api.revokeOtherSessions.path,
  ]);
  const invalidDestinations = new Set<string>([
    codes.INVALID_CALLBACK_URL.code, codes.INVALID_NEW_USER_CALLBACK_URL.code,
    codes.INVALID_ERROR_CALLBACK_URL.code, codes.INVALID_REDIRECT_URL.code,
  ]);
  return Object.assign(instance, {
    handler: async (request: Request) => {
      try {
        const response = await handle(request);
        // BA checks absolute destinations before the endpoint hook. Only URL
        // validation errors are bad input; an untrusted Origin stays forbidden.
        if (response.status !== 403 || !response.headers.get("content-type")?.includes("application/json"))
          return response;
        const body = await response.text();
        const { code } = JSON.parse(body);
        return new Response(body, { status: invalidDestinations.has(code) ? 400 : 403, headers: response.headers });
      } catch {
        logger?.error("Authentication request failed");
        return new Response(null, { status: 500, headers: { "cache-control": "no-store" } });
      }
    },
    drainMail,
    ...workspaces,
  });
}
