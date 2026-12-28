import { randomUUID } from "node:crypto";
import { errorCodes, type FastifyInstance, type FastifyRequest, type FastifyReply } from "fastify";
import type { schema } from "@refref/coredb";
import { arrivalDestination, createTouch, rejectedLanding } from "@refref/referral";
import { sendV1Error, sendV1ReferralError } from "@refref/utils";

export default async function referralRedirectRoutes(fastify: FastifyInstance, options: { host?: string }) {
  const route = options.host ? { constraints: { host: options.host } } : {};
  // maxParamLength is server-wide. Keep the native limit on a shared router.
  if (options.host) fastify.addHook("onRequest", (request, _reply, done) => {
    const params = request.params as Record<string, string>;
    for (const key in params) {
      if (params[key]!.length > 100) return done(new errorCodes.FST_ERR_MAX_PARAM_LENGTH(request.routeOptions.url));
    }
    done();
  });
  /**
   * The arrival of a code, or of a vanity link of it (`link`). The page is
   * the deep link `?to=`, then the link's destination, then the Program
   * landing page; a `to` or a destination on another host than the
   * Project's is ignored (`arrivalDestination`), so this is never an open
   * redirect.
   */
  async function redirect(
    request: FastifyRequest,
    reply: FastifyReply,
    record: typeof schema.referralCode.$inferSelect | undefined,
    link?: typeof schema.referralLink.$inferSelect,
  ) {
    if (!record)
      return sendV1Error(reply, "NOT_FOUND", "Referral code not found");
    const project = await request.db.query.project.findFirst({
      where: (row, { eq }) => eq(row.id, record.projectId),
    });
    if (!project) return sendV1Error(reply, "NOT_FOUND", "Project not found");
    const to = new URL(request.url, "http://refer").searchParams.get("to");
    // The page and the touch do not depend on each other.
    const [page, result] = await Promise.all([
      arrivalDestination(request.db, project.id, record.programId, [
        to,
        link?.destinationUrl,
      ]),
      request.runService(
        createTouch(
          { workspaceId: project.workspaceId, kind: "system", id: "redirect" },
          {
            projectId: project.id,
            refCode: record.code,
            sourceKey: randomUUID(),
            ...(link ? { referralLinkId: link.id } : {}),
          },
        ),
      ),
    ]);
    reply.header("Cache-Control", "no-store");
    reply.header("Referrer-Policy", "no-referrer");
    if (result._tag === "Failure") {
      // After a website is removed, an independent Program landing page
      // still serves the link, but a rejected arrival gets no handoff.
      if (result.failure.code === "invalid") {
        const fallback = page ?? project.url ??
          await rejectedLanding(request.db, project.id, record.programId);
        return fallback
          ? reply.code(307).redirect(fallback)
          : sendV1Error(reply, "NOT_FOUND", "This referral link has no page");
      }
      return sendV1ReferralError(reply, result.failure);
    }
    // The touch and the landing page name the same Program.
    const { landingPageUrl, handoffToken } = result.success;
    if (!landingPageUrl) throw new Error("A new arrival has no landing page.");
    const destination = new URL(page ?? landingPageUrl);
    destination.searchParams.set("refref_handoff", handoffToken);
    return reply.code(307).redirect(destination.toString());
  }
  /** A vanity link of the Project and its code, if the slug has one. */
  async function linkedCode(
    request: FastifyRequest,
    projectId: string,
    slug: string,
  ) {
    const link = await request.db.query.referralLink.findFirst({
      where: (row, { and, eq }) =>
        and(eq(row.projectId, projectId), eq(row.slug, slug)),
    });
    if (!link) return undefined;
    const code = await request.db.query.referralCode.findFirst({
      where: (row, { and, eq }) =>
        and(eq(row.projectId, projectId), eq(row.id, link.refCodeId)),
    });
    return code && { code, link };
  }
  /** `/<code>`: the share link of a referral code. */
  fastify.get<{ Params: { code: string } }>(
    "/:code",
    route,
    async (request, reply) => {
      const code = await request.db.query.referralCode.findFirst({
        where: (row, { eq }) => eq(row.code, request.params.code),
      });
      return redirect(request, reply, code);
    },
  );
  /** `/<project-slug>/<link-slug>`: a vanity link of a Project. */
  fastify.get<{ Params: { projectSlug: string; slug: string } }>(
    "/:projectSlug/:slug",
    route,
    async (request, reply) => {
      const project = await request.db.query.project.findFirst({
        where: (row, { eq }) => eq(row.slug, request.params.projectSlug),
      });
      if (!project) return sendV1Error(reply, "NOT_FOUND", "Project not found");
      const linked = await linkedCode(request, project.id, request.params.slug);
      if (!linked)
        return sendV1Error(reply, "NOT_FOUND", "Referral link not found");
      return redirect(request, reply, linked.code, linked.link);
    },
  );
}
