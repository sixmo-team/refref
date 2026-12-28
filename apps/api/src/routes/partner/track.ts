import { acceptClassic, recordMinorPurchase } from "@refref/referral";
import type { FastifyReply, FastifyRequest } from "fastify";
import { eligibilityConflict, refused } from "./errors.js";

export function track(kind: "signup" | "purchase") {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const direct = request.trackingProfile === "direct";
    const key = request.partnerKey!;
    const body = request.body;
    if (!body || typeof body !== "object" || !("payload" in body) || !body.payload || typeof body.payload !== "object")
      return refused(reply, 400, "INVALID_REQUEST", "Invalid request body", direct);

    // Presence, not truthiness or a successful parse, chooses the contract.
    // Never retry a rejected minor payment through the permissive V1 schema.
    const { payload } = body;
    const minor = "orderAmountMinor" in payload || "referralSnapshot" in payload || "customer" in payload;
    if (minor && (kind === "signup" || "orderAmount" in payload))
      return refused(reply, 400, "INVALID_REQUEST", "Invalid request body", direct);
    if (minor ? direct || !key.grant.actions.includes("purchase") : !key.grant.actions.includes("classic"))
      return refused(reply, 403, "FORBIDDEN", "API key cannot access this operation", direct);

    const result = minor
      ? await request.runService(recordMinorPurchase(key, body))
      : await request.runService(acceptClassic(key, direct ? "direct" : "partner", kind, body));
    if (result._tag === "Success") return result.success;
    const { failure } = result;
    const conflict = eligibilityConflict(reply, failure);
    if (conflict) return conflict;
    switch (failure.code) {
      case "invalid":
        request.log.info({ err: { type: "ReferralError", code: failure.code } }, "Partner request refused");
        return refused(reply, 400, "INVALID_REQUEST", "Invalid request body", direct);
      case "unavailable": return refused(reply, 503, "REFERRAL_UNAVAILABLE", "Referral service unavailable", direct);
      case "forbidden":
      case "environment_mismatch": return refused(reply, 403, "FORBIDDEN", "API key cannot access this operation", direct);
      case "not_found":
        if (!minor && "programId" in body)
          return refused(reply, 403, "FORBIDDEN", "API key cannot access this operation", direct);
        return refused(reply, 404, "NOT_FOUND", "Resource not found", direct);
      case "conflict":
      case "facts_conflict": return refused(reply, 409, "PURCHASE_CONFLICT", "Conflicting purchase facts", direct);
      default: throw failure;
    }
  };
}
