import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { canProvision } from "@refref/auth";
import { schema } from "@refref/coredb";
import { workspaceProject } from "@refref/referral";
import { registerRequestLimits, sendAppsV1Error } from "@refref/utils";
import { workspaceRoles } from "@refref/types";
import { guardBrowserRoutes, type BrowserScope } from "./browser-session.js";

/** The Console session that the `/apps/v1` guard accepted. */
interface ConsoleAccess {
  userId: string;
  /** The Workspace of the route path, with a live membership. */
  workspaceId: string;
  role: (typeof workspaceRoles)[number];
  /**
   * The Project of a `/apps/v1/workspaces/:workspaceId/projects/:projectId/…`
   * route.
   */
  project?: typeof schema.project.$inferSelect;
}

declare module "fastify" {
  interface FastifyRequest {
    /**
     * Set by the `/apps/v1` guard. `request.user` is the Widget token in
     * `apps/api`, so the Console uses another name.
     */
    consoleAccess: ConsoleAccess;
  }
  interface FastifyContextConfig {
    /** The route requires a Workspace owner or admin. */
    consoleAdmin?: boolean;
  }
}

const scopeParams = z.object({
  workspaceId: z.string().optional(),
  projectId: z.string().optional(),
});

/**
 * The Console scope of `/apps/v1`. Each route gets these checks, in this
 * order:
 *
 * 1. A request other than GET or HEAD needs an `Origin` of the trusted list,
 *    and the scope reads only JSON bodies (no `text/plain`).
 * 2. The session, from the session cookie only. `X-Api-Key` never
 *    authenticates a Console route.
 * 3. The `workspaceId` path parameter names a Workspace with a live
 *    `workspaceMember` row of the user, and a known role. The session's
 *    active Workspace plays no part, so each tab acts in the Workspace of
 *    its URL. A Workspace the user is not a member of gets a 404, as an
 *    unknown one.
 * 4. Owner or admin for a route with `config.consoleAdmin`.
 * 5. The `projectId` parameter names a Project of that Workspace. An unknown
 *    ID and an ID of another Workspace get the same 404.
 * 6. At most `requestLimit` requests of the user, in all its Workspaces;
 *    another gets 429 `RATE_LIMIT_EXCEEDED`.
 *
 * Every response has `Cache-Control: private, no-store`.
 */
export default async function consoleScope(
  fastify: FastifyInstance,
  options: BrowserScope & { routes: FastifyPluginAsync },
) {
  guardBrowserRoutes(fastify, options);
  fastify.decorateRequest("consoleAccess");
  fastify.addHook("onRequest", async (request, reply) => {
    // All Console routes require a verified session before membership lookup.
    const userId = request.appUserId!;
    if (request.routeOptions.config.sessionPolicy === "invite" && !await canProvision(fastify.db, userId))
      return sendAppsV1Error(reply, "FORBIDDEN", "Console account required.");
    const { workspaceId, projectId } = scopeParams.parse(request.params);
    if (!workspaceId)
      return sendAppsV1Error(reply, "NOT_FOUND", "Workspace not found.");
    const membership = await fastify.db.query.workspaceMember.findFirst({
      where: and(
        eq(schema.workspaceMember.userId, userId),
        eq(schema.workspaceMember.workspaceId, workspaceId),
      ),
    });
    if (!membership)
      return sendAppsV1Error(reply, "NOT_FOUND", "Workspace not found.");
    const role = workspaceRoles.find((known) => known === membership.role);
    if (!role)
      return sendAppsV1Error(reply, "FORBIDDEN", "Unsupported Workspace role.");
    if (request.routeOptions.config.consoleAdmin && role === "member")
      return sendAppsV1Error(
        reply,
        "FORBIDDEN",
        "Workspace owner or admin required.",
      );

    let project: ConsoleAccess["project"];
    if (projectId !== undefined) {
      project = await workspaceProject(fastify.db, workspaceId, projectId);
      if (!project)
        return sendAppsV1Error(reply, "NOT_FOUND", "Project not found.");
    }

    request.consoleAccess = {
      userId,
      workspaceId,
      role,
      project,
    };
  });

  await registerRequestLimits(fastify, fastify.db, (request) => ({
    key: `console:${request.consoleAccess.userId}`,
    ...options.requestLimit,
  }));
  await fastify.register(options.routes);
}
