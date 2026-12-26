import { Database } from "@refref/coredb/effect";
import { readPartnerProgram } from "@refref/referral";
import { Effect } from "effect";
import type { FastifyInstance } from "fastify";
import type { ApiEnv } from "../../env.js";

export default async function partnerRoutes(app: FastifyInstance, { env }: { env: ApiEnv }) {
  if (!env.PARTNER_ORIGIN) return;
  const partner = new URL(env.PARTNER_ORIGIN).host;
  const direct = env.CLASSIC_API_ORIGIN && new URL(env.CLASSIC_API_ORIGIN).host;
  app.get<{ Params: { id: string } }>("/programs/:id", {
    exposeHeadRoute: false,
    bodyLimit: 256 * 1024,
    onRequest: [
      async (request, reply) => {
        reply.header("cache-control", "private, no-store");
        // The gateway fixes Host. Neither browser Origin nor forwarded headers
        // choose a surface, even where Fastify trusts a proxy for client IPs.
        const host = request.headers.host;
        if (!host || (host !== partner && host !== direct)) {
          reply.callNotFound();
          return reply;
        }
      },
      app.authenticatePartnerKey("classic"),
    ],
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
