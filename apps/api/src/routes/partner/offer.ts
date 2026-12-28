import type { PartnerOfferOperation } from "@refref/api-contracts/v1";
import { adjustPartnerPurchase, partnerOffer } from "@refref/referral";
import type { FastifyReply, FastifyRequest } from "fastify";
import { refused } from "./errors.js";

export function offerHandler(action: PartnerOfferOperation | "adjust") {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const result = action === "adjust"
      ? await request.runService(adjustPartnerPurchase(request.partnerKey!, request.body))
      : await request.runService(partnerOffer(request.partnerKey!, action, request.body));
    if (result._tag === "Success") return result.success;
    switch (result.failure.code) {
      case "invalid": return refused(reply, 400, "INVALID_REQUEST", "Invalid offer request");
      case "not_found": return refused(reply, 404, "NOT_FOUND", "Offer resource not found");
      case "forbidden": case "environment_mismatch": return refused(reply, 403, "FORBIDDEN", "Offer scope required");
      case "facts_conflict": case "conflict":
        return refused(reply, 409, "OFFER_CONFLICT", "Reconcile reservation and invoice before retrying");
      default: return refused(reply, 503, "REFERRAL_UNAVAILABLE", "Offer service unavailable");
    }
  };
}
