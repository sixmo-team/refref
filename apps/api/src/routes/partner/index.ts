import { Database } from "@refref/coredb/effect";
import { readPartnerProgram, resolveReferralCode } from "@refref/referral";
import { partnerOfferAction, partnerOfferContracts, type PartnerOfferOperation } from "@refref/api-contracts/v1";
import type { PartnerAction } from "@refref/types";
import { registerPartnerWidget } from "./embed.js";
import { classicPaths, classicProfile } from "./profile.js";
import { readLandingContext } from "./landing-context.js";
import { offerHandler } from "./offer.js";
import { Effect } from "effect";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiEnv } from "../../env.js";
import { refused, track } from "./track.js";

export default async function partnerRoutes(app: FastifyInstance, { env }: { env: ApiEnv }) {
  if (!env.PARTNER_ORIGIN) return;
  const partner = new URL(env.PARTNER_ORIGIN).host;

  const origin = (allowClassic: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "private, no-store");
    // The gateway fixes Host. Neither browser Origin nor forwarded headers
    // choose a surface, even where Fastify trusts a proxy for client IPs.
    const profile = classicProfile(request.headers.host, env);
    if (!profile || (!allowClassic && profile !== "partner")) {
      reply.callNotFound();
      return reply;
    }
  };

  const json = (action: PartnerAction) => ({
    bodyLimit: 256 * 1024,
    onRequest: [
      origin(action === "classic"),
      app.authenticatePartnerKey(action),
      async (request: FastifyRequest, reply: FastifyReply) => {
        if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
          return refused(reply, 415, "UNSUPPORTED_MEDIA_TYPE", "JSON content type required", classicProfile(request.headers.host, env) === "direct");
      },
    ],
    errorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply) {
      // Parser failures must not expose Fastify's message, input or native details.
      const legacy = classicProfile(request.headers.host, env) === "direct";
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
    app.post(classicPaths.signup + suffix, json("classic"), track("signup", partner));
    app.post(classicPaths.purchase + suffix, {
      ...json("classic"),
      config: { frozenPurchaseHost: partner },
    }, track("purchase", partner));
  }

  app.post(classicPaths.resolve, json("resolve"), async (request, reply) => Effect.runPromise(resolveReferralCode(request.partnerKey!, request.body).pipe(
    Effect.provideService(Database, request.db),
    Effect.match({
      onSuccess: resolution => resolution,
      onFailure: failure => {
        if ("reason" in failure) {
          switch (failure.reason) {
            case "missing": return refused(reply, 404, "REFERRAL_CODE_NOT_FOUND", failure.message);
            case "inactive": return refused(reply, 422, "REFERRAL_CODE_INACTIVE", failure.message);
            case "self": return refused(reply, 409, "REFERRAL_SELF_REFERRAL", failure.message);
            case "claimed": return refused(reply, 409, "REFERRAL_NOT_FIRST_PAYMENT", failure.message);
          }
        }
        if (failure.code === "invalid") return refused(reply, 400, "INVALID_REQUEST", "Invalid request body");
        if (failure.code === "conflict")
          return refused(reply, 422, "REFERRAL_CONDITIONS_NOT_MET", "Current programme conditions do not permit this code");
        return refused(reply, 403, "FORBIDDEN", "Dedicated product/program referral scope required");
      },
    }),
  )));

  app.get<{ Params: { id: string } }>(classicPaths.program, {
    exposeHeadRoute: false,
    bodyLimit: 256 * 1024,
    onRequest: [origin(true), app.authenticatePartnerKey("classic")],
  }, async (request, reply) => {
    try {
      return await Effect.runPromise(readPartnerProgram(request.partnerKey!, request.params.id).pipe(
        Effect.provideService(Database, request.db),
        Effect.match({
          onSuccess: data => ({ success: true, data }),
          onFailure: failure => {
            if (failure.code === "not_found")
              return reply.code(404).send({ error: "Not Found", message: "Program not found" });
            return reply.code(403).send({ error: "Forbidden", message: "API key cannot access this operation" });
          },
        }),
      ));
    } catch {
      request.log.error("Partner program lookup failed");
      return reply.code(500).send({ error: "Internal Server Error", message: "An unexpected error occurred" });
    }
  });
}
