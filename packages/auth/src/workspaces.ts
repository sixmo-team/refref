import { APIError, isAPIError } from "better-auth/api";
import { and, asc, eq, sql } from "drizzle-orm";
import { hasPostgresCode, partnerInstalled, partnerSchema, verifiedPerson, type DBType } from "@refref/coredb";
import { defaultWorkspaceName } from "@refref/types";
import type { AuthConfig } from "./config.js";
import type { Auth, LeaveResult } from "./index.js";
import { isWorkspaceManager, mayEditMember } from "./member-role.js";
import { readableWorkspaceSlug } from "./workspace-slug.js";

const slugAttempts = 5;

// Only native-only installations predate the admission ledger. In an upgraded
// database, absent admission MUST NOT recreate an owner after a portal login.
export async function canProvision(db: Pick<DBType, "select" | "execute">, userId: string): Promise<boolean> {
  if (!(await partnerInstalled(db))) return true;
  const { consoleAdmission } = partnerSchema;
  const [row] = await db.select({ enabled: consoleAdmission.enabled }).from(consoleAdmission)
    .where(eq(consoleAdmission.userId, userId));
  return row?.enabled === true;
}

export async function requireVerifiedPerson(db: DBType, userId: string) {
  if (!(await verifiedPerson(db, userId)))
    throw new APIError("FORBIDDEN", { message: "Verified person required." });
}

/** Personal provisioning and ownership changes share the same recovery and session cleanup. */
export function workspaceOperations(
  { db, schema, logger }: AuthConfig,
  auth: Pick<Auth, "api" | "$ERROR_CODES">,
) {
  const { workspaceMember: member } = schema;
  const hasMembership = async (database: Pick<DBType, "select">, userId: string) => {
    const [row] = await database.select({ id: member.id }).from(member)
      .where(eq(member.userId, userId)).limit(1);
    return !!row;
  };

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

  // A server-side Organization API call runs the same hooks and defaults as
  // interactive creation. Only a slug collision warrants another attempt.
  async function createOwnedWorkspace(userId: string, user: { name: string; email: string }) {
    const name = defaultWorkspaceName(user);
    const stem = user.name.trim() || user.email.split("@")[0] || "workspace";
    for (let attempt = 1; ; attempt++) {
      try {
        return await auth.api.createOrganization({
          body: { name, slug: readableWorkspaceSlug(stem), userId },
        });
      } catch (error) {
        const taken = isAPIError(error)
          ? error.body?.code === auth.$ERROR_CODES.ORGANIZATION_ALREADY_EXISTS.code
          : hasPostgresCode(error, ["23505"], "workspace_slug_unique");
        if (!taken || attempt >= slugAttempts) throw error;
      }
    }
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
        const [user] = await tx.select({ name: schema.user.name, email: schema.user.email })
          .from(schema.user).where(eq(schema.user.id, userId));
        if (!user) throw new Error(`No user ${userId}`);
        const organization = await createOwnedWorkspace(userId, user);
        logger?.info("Created a personal Workspace", {
          userId,
          workspaceId: organization.id,
        });
      }),
    );
  }

  async function enablePersonalWorkspace(userId: string) {
    await requireVerifiedPerson(db, userId);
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
    const { session, user } = schema;
    const ownWorkspace = async () => {
      const [own] = await db
        .select({ workspaceId: member.workspaceId })
        .from(member)
        .where(eq(member.userId, userId))
        .orderBy(
          sql`${member.role} = 'owner' desc`,
          asc(member.createdAt),
          asc(member.id),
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

  // Serialize all ownership changes on the Workspace before reading either
  // member or counting owners. BA's split read/write endpoints are disabled.
  async function lockAndFindActor(tx: WorkspaceTx, workspaceId: string, userId: string) {
    await tx.select({ id: schema.workspace.id }).from(schema.workspace)
      .where(eq(schema.workspace.id, workspaceId)).for("update");
    const [actor] = await tx.select({ role: member.role }).from(member)
      .where(and(eq(member.workspaceId, workspaceId), eq(member.userId, userId)));
    return actor;
  }

  async function lastOwner(tx: WorkspaceTx, workspaceId: string) {
    return (await tx.$count(member, and(eq(member.workspaceId, workspaceId), eq(member.role, "owner")))) === 1;
  }

  const editWorkspaceMember: Auth["editWorkspaceMember"] = async (userId, workspaceId, memberId, role) => {
    const result = await db.transaction(async tx => {
      const actor = await lockAndFindActor(tx, workspaceId, userId);
      if (!actor) return "not_member" as const;
      if (!(await verifiedPerson(tx, userId)) || !isWorkspaceManager(actor.role))
        return "forbidden" as const;
      const target = and(eq(member.workspaceId, workspaceId), eq(member.id, memberId));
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

  async function leaveWorkspace(userId: string, workspaceId: string): Promise<LeaveResult> {
    const left = await db.transaction(async tx => {
      const actor = await lockAndFindActor(tx, workspaceId, userId);
      if (!actor) return "not_member";
      if (actor.role === "owner" && await lastOwner(tx, workspaceId)) return "last_owner";
      await tx.delete(member).where(and(eq(member.workspaceId, workspaceId), eq(member.userId, userId)));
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

  return { enablePersonalWorkspace, ensureDefaultOrganization, editWorkspaceMember, leaveWorkspace,
    repairDefaultOrganization, memberGone };
}
