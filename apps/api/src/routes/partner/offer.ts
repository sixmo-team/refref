import type { PartnerOfferOperation } from "@refref/api-contracts/v1";
import { Database } from "@refref/coredb/effect";
import { adjustPartnerPurchase, partnerOffer, type ReferralError } from "@refref/referral";
import { Effect } from "effect";
import type { FastifyReply, FastifyRequest } from "fastify";
import { refused } from "./track.js";

export function offerHandler(action: PartnerOfferOperation | "adjust") {
  return (request: FastifyRequest, reply: FastifyReply) => {
    const op: Effect.Effect<unknown, ReferralError, Database> = action === "adjust"
      ? adjustPartnerPurchase(request.partnerKey!, request.body)
      : partnerOffer(request.partnerKey!, action, request.body);
    return Effect.runPromise(op.pipe(
      Effect.provideService(Database, request.db),
      Effect.match({ onSuccess: receipt => receipt, onFailure: failure => {
        switch (failure.code) {
          case "invalid": return refused(reply, 400, "INVALID_REQUEST", "Invalid offer request");
          case "not_found": return refused(reply, 404, "NOT_FOUND", "Offer resource not found");
          case "forbidden": case "environment_mismatch": return refused(reply, 403, "FORBIDDEN", "Offer scope required");
          case "facts_conflict": case "conflict":
            return refused(reply, 409, "OFFER_CONFLICT", "Reconcile reservation and invoice before retrying");
          default: return refused(reply, 503, "REFERRAL_UNAVAILABLE", "Offer service unavailable");
        }
      } }),
    ));
  };
}
