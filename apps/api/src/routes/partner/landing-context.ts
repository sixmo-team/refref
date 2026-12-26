import { Database } from "@refref/coredb/effect";
import { landingContext } from "@refref/referral";
import { Effect } from "effect";
import type { FastifyReply, FastifyRequest } from "fastify";
import { refused } from "./track.js";

export function readLandingContext(request: FastifyRequest, reply: FastifyReply) {
  if (request.headers.origin || request.headers["sec-fetch-site"])
    return refused(reply, 403, "FORBIDDEN", "Context not available");
  return Effect.runPromise(landingContext(request.partnerKey!, request.body).pipe(
    Effect.provideService(Database, request.db),
    Effect.match({
      onFailure: failure => {
        request.log.info("Partner context read refused");
        return failure.code === "invalid" ? refused(reply, 400, "INVALID_REQUEST", "Invalid context request")
          : refused(reply, 403, "FORBIDDEN", "Context not available");
      },
      onSuccess: context => {
        request.log.info("Partner context read authorized");
        return context;
      },
    }),
  ));
}
