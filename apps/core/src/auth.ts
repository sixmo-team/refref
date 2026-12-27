import { pruneRequestLimits, schema, verifiedPerson, type DBType } from "@refref/coredb";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { adminInvitationRoles, type Auth } from "@refref/auth";
import { apiKeyIssueBase, partnerKeyRequest } from "@refref/api-contracts/v1";
import { canIssuePartnerKey } from "@refref/referral";
import {
  apiKeyAccess,
  apiKeyPresetPermissions,
  apiKeyPresets,
  apiKeyResources,
  apiKeyStatements,
  knownApiKeyPermissions,
  partnerGrantSchema,
  partnerKeyAccess,
  partnerKeyStatements,
  type ProjectEnvironment,
} from "@refref/types";

/**
 * Whether each listed Project belongs to the Workspace and the environment,
 * in one query: the Project list of a scoped key.
 */
async function projectsBelong(
  db: Pick<DBType, "select">,
  workspaceId: string,
  projectIds: readonly string[],
  environment: ProjectEnvironment,
) {
  const wanted = [...new Set(projectIds)];
  const found = await db
    .select({ id: schema.project.id })
    .from(schema.project)
    .where(
      and(
        inArray(schema.project.id, wanted),
        eq(schema.project.workspaceId, workspaceId),
        eq(schema.project.environment, environment),
      ),
    );
  return found.length === wanted.length;
}

/** A proxy must not cache a session or Console data. */
export const privateNoStore = "private, no-store";

/**
 * Serves Better Auth at `/api/auth/*`. The responses are the
 * Better Auth responses, not the API error envelope. Better Auth checks the
 * `Origin` of its own routes against the trusted origins.
 */
export default async function authRoutes(
  fastify: FastifyInstance,
  {
    auth,
    baseURL,
    consoleOrigins,
  }: {
    auth: Auth;
    baseURL: string;
    consoleOrigins: readonly string[];
  },
) {
  // The request limit rows of past windows.
  const cleanup = () =>
    pruneRequestLimits(fastify.db).catch((error: unknown) =>
      fastify.log.warn({ error }, "Request limit maintenance failed."),
    );
  await cleanup();
  const timer = setInterval(() => {
    void cleanup();
  }, 3_600_000);
  timer.unref();
  fastify.addHook("onClose", async () => {
    clearInterval(timer);
  });
  /** The JSON body of a route in this scope, which keeps raw bytes. */
  const jsonBody = (body: unknown): unknown => {
    try {
      return JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : "");
    } catch {
      return undefined;
    }
  };
  const sessionOf = (cookie: string | undefined) =>
    auth.api.getSession({ headers: new Headers({ cookie: cookie ?? "" }) });
  fastify.post("/api/auth/refref/personal-workspace", async (request, reply) => {
    reply.header("cache-control", privateNoStore);
    if (!consoleOrigins.includes(request.headers.origin ?? ""))
      return reply.code(403).send({ message: "Origin not allowed." });
    const session = await sessionOf(request.headers.cookie);
    if (!session) return reply.code(401).send({ message: "Sign in again." });
    // Never take a target identity or a role from the request.
    try {
      await auth.enablePersonalWorkspace(session.user.id);
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && error.statusCode === 403)
        return reply.code(403).send({ message: "Verified person required." });
      throw error;
    }
  });
  // Better Auth list() has no continuation token. Page by the table key,
  // never by a position in the adapter's (bounded) first result.
  const pageQuery = z.strictObject({
    limit: z.coerce.number().int().min(1).max(100).default(100),
    after: z.string().min(1).max(128).optional(),
  });
  const invitations = pageQuery.extend({
    organizationId: z.string().min(1).max(128),
    status: z.literal("pending").optional(),
  });
  const page = <Row extends { id: string }>(userId: string, items: Row[], limit: number) => {
    if (items.length <= limit) return { userId, items };
    items.pop();
    return { userId, items, nextCursor: items[limit - 1]!.id };
  };
  for (const resource of ["workspaces", "invitations"] as const) {
    fastify.get(`/api/auth/refref/${resource}`, async (request, reply) => {
      reply.header("cache-control", privateNoStore);
      if (request.headers.origin && !consoleOrigins.includes(request.headers.origin))
        return reply.code(403).send({ message: "Origin not allowed." });
      const session = await sessionOf(request.headers.cookie);
      if (!session) return reply.code(401).send({ message: "Sign in again." });
      const userId = session.user.id;
      if (!(await verifiedPerson(fastify.db, userId)))
        return reply.code(403).send({ message: "Verified person required." });
      const { workspace, workspaceMember: member, invitation } = schema;
      if (resource === "workspaces") {
        const query = pageQuery.safeParse(request.query);
        if (!query.success) return reply.code(400).send({ message: "Invalid page." });
        const { limit, after } = query.data;
        if (!after) await auth.ensureDefaultOrganization(userId);
        const items = await fastify.db.select({ id: workspace.id, name: workspace.name,
          slug: workspace.slug, createdAt: workspace.createdAt, logo: workspace.logo })
          .from(member).innerJoin(workspace, eq(member.workspaceId, workspace.id))
          .where(and(eq(member.userId, userId), after ? gt(workspace.id, after) : undefined))
          .orderBy(workspace.id).limit(limit + 1);
        return page(userId, items, limit);
      }
      const query = invitations.safeParse(request.query);
      if (!query.success) return reply.code(400).send({ message: "Invalid page." });
      const { organizationId, status, limit, after } = query.data;
      return fastify.db.transaction(async tx => {
        const [actor] = await tx.select({ role: member.role }).from(member)
          .where(and(eq(member.userId, userId), eq(member.workspaceId, organizationId))).for("share");
        if (actor?.role !== "admin" && actor?.role !== "owner")
          return reply.code(403).send({ message: "Workspace owner or admin required." });
        const items = await tx.select({ id: invitation.id, email: invitation.email, role: invitation.role,
          status: invitation.status, inviterId: invitation.inviterId, organizationId: invitation.organizationId,
          expiresAt: invitation.expiresAt, createdAt: invitation.createdAt })
          .from(invitation).where(and(eq(invitation.organizationId, organizationId),
            actor.role === "owner" ? undefined : inArray(invitation.role, adminInvitationRoles),
            after ? gt(invitation.id, after) : undefined,
            status ? and(eq(invitation.status, status), sql`${invitation.expiresAt} > now()`) : undefined))
          .orderBy(invitation.id).limit(limit + 1);
        return page(userId, items, limit);
      });
    });
  }
  // BA slices after reading a bounded set. Read only the fields of the
  // management view and check membership again for every page.
  const inventoryQuery = z.strictObject({
    organizationId: z.string().min(1).max(128),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    before: z.base64url().max(2048).optional(),
  });
  const keyPosition = z.strictObject({
    organizationId: z.string(),
    id: z.string().min(1).max(128),
    at: z.iso.datetime({ local: true, precision: 6 }),
  });
  fastify.get("/api/auth/refref/api-keys", async (request, reply) => {
    reply.header("cache-control", privateNoStore);
    if (request.headers.origin && !consoleOrigins.includes(request.headers.origin))
      return reply.code(403).send({ message: "Origin not allowed." });
    const session = await sessionOf(request.headers.cookie);
    if (!session) return reply.code(401).send({ message: "Sign in again." });
    if (!(await verifiedPerson(fastify.db, session.user.id)))
      return reply.code(403).send({ message: "Verified person required." });
    const parsed = inventoryQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ message: "Invalid page." });
    const { organizationId, limit, before } = parsed.data;
    const membership = await fastify.db.query.workspaceMember.findFirst({
      columns: { role: true },
      where: and(
        eq(schema.workspaceMember.userId, session.user.id),
        eq(schema.workspaceMember.workspaceId, organizationId),
      ),
    });
    if (membership?.role !== "admin" && membership?.role !== "owner")
      return reply.code(403).send({ message: "Workspace owner or admin required." });
    const { id, createdAt, name, start, configId, permissions, expiresAt, lastRequest, referenceId } = schema.apikey;
    let boundary;
    if (before !== undefined) {
      const position = keyPosition.safeParse(jsonBody(Buffer.from(before, "base64url")));
      if (!position.success || position.data.organizationId !== organizationId)
        return reply.code(400).send({ message: "Invalid cursor." });
      boundary = sql`(${createdAt}, ${id}) < (${position.data.at}::timestamp, ${position.data.id})`;
    }
    const keys = await fastify.db
      .select({
        id, name, configId, createdAt, expiresAt, lastRequest, start, permissions, metadata: schema.apikey.metadata,
        // Date loses the last three digits of a PostgreSQL timestamp.
        at: sql<string>`to_char(${createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
      })
      .from(schema.apikey)
      .where(and(eq(referenceId, organizationId), boundary))
      .orderBy(desc(createdAt), desc(id))
      .limit(limit + 1);
    const hasMore = keys.length > limit;
    if (hasMore) keys.pop();
    const last = keys.at(-1);
    const nextCursor = hasMore && last
      ? Buffer.from(JSON.stringify({ organizationId, id: last.id, at: last.at })).toString("base64url")
      : undefined;
    const items = keys.map(({ at: _at, permissions, metadata, start, ...row }) => {
      const stored = permissions && jsonBody(Buffer.from(permissions));
      const access = apiKeyAccess(stored);
      const partner = metadata ? partnerKeyAccess({
        id: row.id, configId: row.configId, referenceId: organizationId,
        permissions: stored, metadata: jsonBody(Buffer.from(metadata)),
      }) : undefined;
      return {
        ...row,
        start: start?.slice(0, 16) ?? null,
        permissions: access ? apiKeyStatements(access.permissions, access.projectIds) : null,
        partnerGrant: partner?.grant,
      };
    });
    return { items, nextCursor };
  });
  // A scoped API key. Better Auth accepts key permissions only
  // from the server, so the Console creates keys here. Better Auth checks
  // that the session user may create keys in the Workspace (owner or admin).
  const nativeKey = apiKeyIssueBase.extend({
    preset: z.enum(apiKeyPresets),
    // Only for the custom preset.
    permissions: z
      .partialRecord(z.enum(apiKeyResources), z.array(z.string()).min(1))
      .optional(),
    // Absent: every Project of the environment, also later ones.
    projectIds: z.array(z.string().min(1).max(128)).min(1).max(200).optional(),
  });
  const scopedKey = z.discriminatedUnion("preset", [nativeKey, partnerKeyRequest]);
  fastify.post("/api/auth/refref/api-keys", async (request, reply) => {
    reply.header("cache-control", privateNoStore);
    if (!consoleOrigins.includes(request.headers.origin ?? ""))
      return reply.code(403).send({ message: "Origin not allowed." });
    const session = await sessionOf(request.headers.cookie);
    if (!session) return reply.code(401).send({ message: "Sign in again." });
    if (!(await verifiedPerson(fastify.db, session.user.id)))
      return reply.code(403).send({ message: "Verified person required." });
    const input = scopedKey.safeParse(jsonBody(request.body));
    if (!input.success)
      return reply.code(400).send({
        message: input.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      });
    const body = input.data;
    let statements: { permissions: Record<string, string[]>; metadata?: Record<string, unknown> };
    if (body.preset === "partner") {
      const grant = partnerGrantSchema.safeParse({
        workspaceId: body.organizationId, environment: body.configId,
        projectId: body.projectId, programId: body.programId ?? null, actions: body.actions,
      });
      if (!grant.success)
        return reply.code(400).send({ message: "Choose classic or actions for one program." });
      if (!(await fastify.db.transaction(tx => canIssuePartnerKey(tx, session.user.id, grant.data))))
        return reply.code(403).send({ message: "Partner key scope not allowed." });
      statements = partnerKeyStatements(grant.data, session.user.id);
    } else {
      const permissions = body.preset === "custom"
        ? knownApiKeyPermissions(body.permissions ?? {})
        : apiKeyPresetPermissions[body.preset];
      if (Object.keys(permissions).length === 0)
        return reply.code(400).send({ message: "Choose at least one permission." });
      if (body.projectIds && !(await projectsBelong(fastify.db, body.organizationId, body.projectIds, body.configId)))
        return reply.code(400).send({ message: "Choose Projects of this Workspace and environment." });
      statements = { permissions: apiKeyStatements(permissions, body.projectIds ? [...new Set(body.projectIds)] : undefined) };
    }
    try {
      const created = await auth.api.createApiKey({
        body: {
          configId: body.configId,
          name: body.name,
          organizationId: body.organizationId,
          userId: session.user.id,
          ...(body.expiresIn && { expiresIn: body.expiresIn }),
          ...statements,
        },
      });
      if (body.preset !== "partner") return reply.code(200).send(created);
      const { id, key, name, configId, expiresAt, start } = created;
      return reply.code(200).send({ id, key, name, configId, expiresAt, start });
    } catch (error) {
      const status =
        typeof error === "object" &&
        error !== null &&
        "statusCode" in error &&
        typeof error.statusCode === "number"
          ? error.statusCode
          : 500;
      if (status >= 500) throw error;
      return reply
        .code(status)
        .send({ message: "You cannot create API keys in this Workspace." });
    }
  });
  // Better Auth parses each body itself, so this scope keeps the raw bytes.
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser(
    "*",
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );

  fastify.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    handler: async (request, reply) => {
      const url = new URL(request.url, baseURL);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (Array.isArray(value))
          for (const item of value) headers.append(name, item);
        else if (value !== undefined) headers.set(name, value);
      }
      // Better Auth reads the client IP from `X-Forwarded-For`, and a client
      // can send any value of it. So core sends the address that Fastify
      // resolves (`TRUST_PROXY`).
      headers.set("x-forwarded-for", request.ip);
      const response = await auth.handler(
        new Request(url, {
          method: request.method,
          headers,
          body: Buffer.isBuffer(request.body) ? request.body : undefined,
        }),
      );
      reply.status(response.status);
      // The Better Auth limiter sends its wait only as `X-Retry-After`.
      const retryAfter = response.headers.get("x-retry-after");
      if (response.status === 429 && retryAfter)
        reply.header("retry-after", retryAfter);
      // Each Set-Cookie header stays a separate header.
      for (const [name, value] of response.headers)
        if (name !== "set-cookie") reply.header(name, value);
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) reply.header("set-cookie", cookies);
      reply.header("cache-control", privateNoStore);
      const body = Buffer.from(await response.arrayBuffer());
      return reply.send(body.length > 0 ? body : undefined);
    },
  });
}
