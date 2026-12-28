import type { PartnerOfferOperation } from "@refref/api-contracts/v1";
import type { ApiEnv } from "../../env.js";

export type ClassicProfile = "direct" | "partner";

declare module "fastify" {
  interface FastifyRequest {
    trackingProfile: ClassicProfile | null;
  }
  interface FastifyContextConfig {
    // All other tracking endpoints are partner-only.
    classicAccess?: "classic" | "purchase";
  }
}

/** Only the gateway's fixed Host selects a profile, never Origin or forwarding headers. */
export function profileForHost(env: ApiEnv) {
  const partner = env.PARTNER_ORIGIN && new URL(env.PARTNER_ORIGIN).host;
  const direct = env.CLASSIC_API_ORIGIN && env.CLASSIC_REFER_ORIGIN && new URL(env.CLASSIC_API_ORIGIN).host;
  return (host: string | undefined): ClassicProfile | null => {
    if (!host || !partner) return null;
    if (host === partner) return "partner";
    return host === direct ? "direct" : null;
  };
}

// Fastify registers these under /tracking/v1. Neither external document
// includes the ingress prefix in its path keys.
export const classicPaths = {
  program: "/programs/:id",
  signup: "/track/signup",
  purchase: "/track/purchase",
  widget: "/widget/init",
  resolve: "/referrals/resolve",
  landing: "/landing-context",
  adjust: "/offer/adjust",
  offer: (action: PartnerOfferOperation) => `/offer/${action}`,
} as const;
