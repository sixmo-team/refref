import type { PurchaseAck } from "@refref/api-contracts/v1";
import { Database } from "@refref/coredb/effect";
import { acceptClassic, recordMinorPurchase, type ReferralError } from "@refref/referral";
import { Effect } from "effect";
import type { FastifyReply, FastifyRequest } from "fastify";

export function refused(reply: FastifyReply, statusCode: number, code: string, message: string, direct = false) {
  if (direct && code === "INVALID_REQUEST") message = "Invalid request body.";
  return reply.code(statusCode).send(direct ? { success: false, message } : { success: false, code, statusCode, message });
}

export function track(kind: "signup" | "purchase", partner: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const direct = request.headers.host !== partner;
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

    const operation: Effect.Effect<Pick<PurchaseAck, "success" | "message" | "eventId">, ReferralError, Database> = minor
      ? recordMinorPurchase(key, body)
      : acceptClassic(key, direct ? "direct" : "partner", kind, body);
    return Effect.runPromise(operation.pipe(
      Effect.provideService(Database, request.db),
      Effect.match({
        onSuccess: ack => ack,
        onFailure: failure => {
          if ("reason" in failure) {
            if (failure.reason === "self") return refused(reply, 409, "REFERRAL_SELF_REFERRAL", failure.message);
            if (failure.reason === "claimed") return refused(reply, 409, "REFERRAL_NOT_FIRST_PAYMENT", failure.message);
          }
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
        },
      }),
    ));
  };
}
