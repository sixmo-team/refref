import { readPartnerProgram, resolveReferralCode } from "@refref/referral";
import { partnerOfferAction, partnerOfferContracts, type PartnerOfferOperation } from "@refref/api-contracts/v1";
import type { PartnerAction } from "@refref/types";
import { registerPartnerWidget } from "./embed.js";
import { classicPaths, profileForHost } from "./profile.js";
import { readLandingContext } from "./landing-context.js";
import { offerHandler } from "./offer.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiEnv } from "../../env.js";
import { eligibilityConflict, refused } from "./errors.js";
import { track } from "./track.js";

export default async function partnerRoutes(app: FastifyInstance, { env }: { env: ApiEnv }) {
  if (!env.PARTNER_ORIGIN) return;
  const profileOf = profileForHost(env);
  app.decorateRequest("trackingProfile", null);
  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const profile = profileOf(request.headers.host);
    if (!profile || (profile === "direct" && !request.routeOptions.config.classicAccess)) {
      reply.callNotFound();
      return reply;
    }
    request.trackingProfile = profile;
  });

  const json = (action: PartnerAction) => ({
    bodyLimit: 256 * 1024,
    onRequest: [
      app.authenticatePartnerKey(action),
      async (request: FastifyRequest, reply: FastifyReply) => {
        if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
          return refused(reply, 415, "UNSUPPORTED_MEDIA_TYPE", "JSON content type required", request.trackingProfile === "direct");
      },
    ],
    errorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply) {
      // Parser failures must not expose Fastify's message, input or native details.
      const legacy = request.trackingProfile === "direct";
      if (error instanceof Error && "statusCode" in error && (error.statusCode === 400 || error.statusCode === 413))
        return refused(reply, error.statusCode, "INVALID_REQUEST", "Invalid request body", legacy);
      request.log.error("Partner referral request failed");
      const status = request.partnerKey?.grant.actions.includes("classic") ? 500 : 503;
      return refused(reply, status, "REFERRAL_UNAVAILABLE", legacy ? "Internal Server Error" : "Referral service unavailable", legacy);
    },
  });

  registerPartnerWidget(app, env);
  app.post(classicPaths.landing, json("landing:read"), readLandingContext);
  app.post(classicPaths.adjust, json("adjust"), offerHandler("adjust"));
  for (const action of Object.keys(partnerOfferContracts) as PartnerOfferOperation[]) {
    app.post(classicPaths.offer(action), json(partnerOfferAction(action)), offerHandler(action));
  }
  // B/F registered these two POSTs at the root of a prefixed plugin.
  // Keep both forms without redirecting the body or relaxing other routes.
  for (const suffix of ["", "/"]) {
    app.post(classicPaths.signup + suffix, {
      ...json("classic"), config: { classicAccess: "classic" },
    }, track("signup"));
    app.post(classicPaths.purchase + suffix, {
      ...json("classic"), config: { classicAccess: "purchase" },
    }, track("purchase"));
  }

  app.post(classicPaths.resolve, json("resolve"), async (request, reply) => {
    const result = await request.runService(resolveReferralCode(request.partnerKey!, request.body));
    if (result._tag === "Success") return result.success;
    const { failure } = result;
    const conflict = eligibilityConflict(reply, failure);
    if (conflict) return conflict;
    if ("reason" in failure) {
      if (failure.reason === "missing") return refused(reply, 404, "REFERRAL_CODE_NOT_FOUND", failure.message);
      if (failure.reason === "inactive") return refused(reply, 422, "REFERRAL_CODE_INACTIVE", failure.message);
    }
    if (failure.code === "invalid") return refused(reply, 400, "INVALID_REQUEST", "Invalid request body");
    if (failure.code === "conflict")
      return refused(reply, 422, "REFERRAL_CONDITIONS_NOT_MET", "Current programme conditions do not permit this code");
    return refused(reply, 403, "FORBIDDEN", "Dedicated product/program referral scope required");
  });

  app.get<{ Params: { id: string } }>(classicPaths.program, {
    exposeHeadRoute: false,
    bodyLimit: 256 * 1024,
    config: { classicAccess: "classic" },
    onRequest: app.authenticatePartnerKey("classic"),
  }, async (request, reply) => {
    try {
      const result = await request.runService(readPartnerProgram(request.partnerKey!, request.params.id));
      if (result._tag === "Success") return { success: true, data: result.success };
      if (result.failure.code === "not_found")
        return reply.code(404).send({ error: "Not Found", message: "Program not found" });
      return reply.code(403).send({ error: "Forbidden", message: "API key cannot access this operation" });
    } catch {
      request.log.error("Partner program lookup failed");
      return reply.code(500).send({ error: "Internal Server Error", message: "An unexpected error occurred" });
    }
  });
}
