import { landingContext } from "@refref/referral";
import type { FastifyReply, FastifyRequest } from "fastify";
import { refused } from "./errors.js";

export async function readLandingContext(request: FastifyRequest, reply: FastifyReply) {
  if (request.headers.origin || request.headers["sec-fetch-site"])
    return refused(reply, 403, "FORBIDDEN", "Context not available");
  const result = await request.runService(landingContext(request.partnerKey!, request.body));
  if (result._tag === "Success") {
    request.log.info("Partner context read authorized");
    return result.success;
  }
  request.log.info("Partner context read refused");
  return result.failure.code === "invalid" ? refused(reply, 400, "INVALID_REQUEST", "Invalid context request")
    : refused(reply, 403, "FORBIDDEN", "Context not available");
}
