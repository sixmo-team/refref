import type { PartnerOfferOperation } from "@refref/api-contracts/v1";
import type { ApiEnv } from "../../env.js";

export type ClassicProfile = "direct" | "partner";

/** Only the gateway's fixed upstream authority selects a profile. */
export function classicProfile(host: string | undefined, env: ApiEnv): ClassicProfile | undefined {
  if (!host || !env.PARTNER_ORIGIN) return undefined;
  // originSchema already canonicalizes each HTTP(S) origin (no path or
  // trailing slash). Compare the entire authority, including its port.
  const partner = env.PARTNER_ORIGIN;
  if (host === partner.slice(partner.indexOf("://") + 3)) return "partner";
  const direct = env.CLASSIC_API_ORIGIN;
  if (direct && env.CLASSIC_REFER_ORIGIN && host === direct.slice(direct.indexOf("://") + 3))
    return "direct";
  return undefined;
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
