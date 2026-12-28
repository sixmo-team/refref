import type { ReferralError } from "@refref/referral";
import type { FastifyReply } from "fastify";

/** The direct SDK predates partner error codes and expects a different body. */
export function refused(reply: FastifyReply, statusCode: number, code: string, message: string, direct = false) {
  if (direct && code === "INVALID_REQUEST") message = "Invalid request body.";
  return reply.code(statusCode).send(direct ? { success: false, message } : { success: false, code, statusCode, message });
}

/** Both a preview and the final first-payment check report these two conflicts. */
export function eligibilityConflict(reply: FastifyReply, failure: ReferralError) {
  if (!("reason" in failure)) return;
  if (failure.reason === "self") return refused(reply, 409, "REFERRAL_SELF_REFERRAL", failure.message);
  if (failure.reason === "claimed") return refused(reply, 409, "REFERRAL_NOT_FIRST_PAYMENT", failure.message);
  return undefined;
}
