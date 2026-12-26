import { portalContracts, portalRoutes, type PortalOperation } from "@refref/api-contracts/apps/v1";
import type { Auth } from "@refref/auth";
import { verifiedPerson } from "@refref/coredb";
import { portalOperation } from "@refref/referral";
import { clientAddressKey, registerRequestLimits, sendAppsV1Error, type RequestLimit } from "@refref/utils";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appsV1Request, appsV1RouteSchema, sendServiceResult, type AppsV1RouteTypes } from "./apps-v1-route.js";
import { privateNoStore } from "./auth.js";

declare module "fastify" {
  interface FastifyRequest { portalUserId: string | null }
  interface FastifyContextConfig { portalRules?: boolean }
}

// The portal has no implicit path scope. Project/program IDs are validated
// request fields and never authorize the session by themselves.
const scopeParams = new Set<string>();
const noQuery = z.strictObject({});

export default async function partnerScope(fastify: FastifyInstance, {
  auth, trustedOrigins, requestLimit,
}: { auth: Auth; trustedOrigins: string[]; requestLimit: RequestLimit }) {
  const origins = new Set(trustedOrigins);
  fastify.removeContentTypeParser("text/plain");
  fastify.decorateRequest("portalUserId", null);
  fastify.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", privateNoStore);
    const write = request.method !== "GET" && request.method !== "HEAD";
    if (write && !origins.has(request.headers.origin ?? ""))
      return sendAppsV1Error(reply, "FORBIDDEN", "Origin not allowed.");
    const cookie = request.headers.cookie;
    const session = cookie ? await auth.api.getSession({ headers: new Headers({ cookie }) }) : null;
    request.portalUserId = session?.user.id ?? null;
    const expected = request.headers["x-refref-user"];
    if (!session && !request.routeOptions.config.portalRules)
      return sendAppsV1Error(reply, "AUTH_REQUIRED", "Sign in to continue.");
    if ((write || expected !== undefined) && expected !== request.portalUserId)
      return sendAppsV1Error(reply, "FORBIDDEN", "Session has changed.");
    // Only the document service decides whether a particular edition is public.
    if (request.routeOptions.config.portalRules || !session) return;
    if (!await verifiedPerson(fastify.db, session.user.id))
      return sendAppsV1Error(reply, "FORBIDDEN", "Verified person required.");
  });
  await registerRequestLimits(fastify, fastify.db, request => ({
    ...requestLimit,
    key: request.routeOptions.config.portalRules
      ? `partner:rules:${clientAddressKey(request.ip)}`
      : `partner:user:${request.portalUserId}`,
  }));
  for (const key of Object.keys(portalRoutes) as PortalOperation[]) {
    const { method, path } = portalRoutes[key];
    fastify.route<AppsV1RouteTypes>({
      method, url: path, config: { portalRules: key === "rules" },
      schema: {
        ...appsV1RouteSchema(method, path, portalContracts[key], scopeParams),
        ...(method !== "GET" && { querystring: noQuery }),
      },
      handler: (request, reply) => sendServiceResult(request, reply,
        portalOperation(request.portalUserId, key, appsV1Request(request, method, scopeParams))),
    });
  }
}
