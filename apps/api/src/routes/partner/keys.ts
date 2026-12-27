import type { Auth } from "@refref/auth";
import { consumeRequestLimit } from "@refref/coredb";
import { partnerKeyMember } from "@refref/referral";
import { partnerKeyAccess, type PartnerAction, type PartnerKey } from "@refref/types";
import type { FastifyReply, FastifyRequest } from "fastify";

declare module "fastify" {
  interface FastifyContextConfig {
    // Only the dual-contract purchase route admits a second grant, on F.
    frozenPurchaseHost?: string;
  }
  interface FastifyRequest {
    partnerKey?: PartnerKey;
  }
  interface FastifyInstance {
    authenticatePartnerKey: (action: PartnerAction) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

const limited = (reply: FastifyReply, seconds: number) =>
  reply.header("retry-after", String(seconds)).code(429).send({
    error: "Too Many Requests", message: "API key rate limit exceeded",
  });

/** Authentication and the shared counter run before parsing any body. The
 * native Fastify preHandler runs too late here, so use its PG store directly. */
export function partnerKeyGuard(auth: Auth, action: PartnerAction) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const key = request.headers["x-api-key"];
    if (typeof key !== "string" || !key || request.headers.authorization !== undefined)
      return reply.code(401).send({ error: "Unauthorized", message: "API key required. Provide X-Api-Key header." });
    try {
      const result = await auth.api.verifyApiKey({ body: { key } });
      if (result.error?.code === "RATE_LIMITED") return limited(reply, 60);
      if (!result.valid || !result.key)
        return reply.code(401).send({ error: "Unauthorized", message: "Invalid API key" });
      if (!result.key.enabled)
        return reply.code(401).send({ error: "Unauthorized", message: "API key is disabled" });
      const access = partnerKeyAccess(result.key);
      if (!access)
        return reply.code(403).send({ error: "Forbidden", message: "API key does not have permissions for this organization" });
      const frozenHost = request.routeOptions.config.frozenPurchaseHost;
      if (!access.grant.actions.includes(action) &&
          !(frozenHost && request.headers.host === frozenHost && access.grant.actions.includes("purchase")))
        return reply.code(403).send({ error: "Forbidden", message: "Dedicated referral key cannot access this operation" });
      const count = await consumeRequestLimit(request.db, `partner:key:${access.id}`, 60_000);
      if (count.current > 120) return limited(reply, Math.max(1, Math.ceil(count.ttl / 1000)));
      // Better Auth's default daily limiter is off. Honor explicit issuer
      // limits in the same shared store without raising the service ceiling.
      const { rateLimitEnabled, rateLimitMax, rateLimitTimeWindow } = result.key;
      if (rateLimitEnabled && rateLimitMax !== null && rateLimitTimeWindow !== null) {
        const bucket = rateLimitTimeWindow === 60_000 ? count :
          await consumeRequestLimit(request.db, `partner:grant:${access.id}`, rateLimitTimeWindow);
        if (bucket.current > rateLimitMax) return limited(reply, Math.max(1, Math.ceil(bucket.ttl / 1000)));
      }
      // A revoked issuer must not reach the body parser. The command still
      // rechecks under lock; reads have no body and only need that check.
      if (request.method === "POST" && !await request.db.transaction(tx => partnerKeyMember(tx, access.issuedBy, access.grant)))
        return reply.code(403).send({ error: "Forbidden", message: "API key cannot access this operation" });
      request.partnerKey = access;
    } catch {
      request.log.error("Partner key verification unavailable");
      return reply.code(503).send({ error: "Service Unavailable", message: "API key verification unavailable" });
    }
  };
}
