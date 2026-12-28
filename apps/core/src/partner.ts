import { portalContracts, portalRoutes, type PortalOperation } from "@refref/api-contracts/apps/v1";
import { portalOperation } from "@refref/referral";
import { clientAddressKey, registerRequestLimits } from "@refref/utils";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appsV1Request, appsV1RouteSchema, sendServiceResult, type AppsV1RouteTypes } from "./apps-v1-route.js";
import { guardBrowserRoutes, type BrowserScope } from "./browser-session.js";

// The portal has no implicit path scope. Project/program IDs are validated
// request fields and never authorize the session by themselves.
const scopeParams = new Set<string>();
const noQuery = z.strictObject({});

export default async function partnerScope(fastify: FastifyInstance, options: BrowserScope) {
  guardBrowserRoutes(fastify, options);
  await registerRequestLimits(fastify, fastify.db, request => ({
    ...options.requestLimit,
    key: request.routeOptions.config.sessionPolicy === "rules"
      ? `partner:rules:${clientAddressKey(request.ip)}`
      : `partner:user:${request.appUserId}`,
  }));
  for (const key of Object.keys(portalRoutes) as PortalOperation[]) {
    const { method, path } = portalRoutes[key];
    fastify.route<AppsV1RouteTypes>({
      method, url: path, config: { sessionPolicy: key === "rules" ? "rules" : "partner" },
      schema: {
        ...appsV1RouteSchema(method, path, portalContracts[key], scopeParams),
        ...(method !== "GET" && { querystring: noQuery }),
      },
      handler: (request, reply) => sendServiceResult(request, reply,
        portalOperation(request.appUserId, key, appsV1Request(request, method, scopeParams))),
    });
  }
}
