import { isIP } from "node:net";
import { isPrivateAddress } from "../packages/referral/src/private-address.ts";
import { webhookTransportFromEnv } from "../packages/referral/src/webhook-origins.ts";

// The managed resolver and filter must agree on one public pin per host.
// A webhook is never a route to the hosted product or its telemetry.
const denied = /(?:^|\.)(?:localhost|local|internal|refref\.(?:ai|app)|posthog\.(?:com|eu)|google-analytics\.com|googletagmanager\.com|submit-form\.com|resend\.com|postbox\.cloud\.yandex\.net)$/;

export function privateWebhookRoutes(destinations) {
  if (!Array.isArray(destinations) || !destinations.length || destinations.length > 16)
    throw new Error("Invalid private webhook destinations");
  const pins = new Map();
  const origins = new Set();
  return destinations.map(destination => {
    const { origin, address } = destination ?? {};
    const url = typeof origin === "string" && URL.parse(origin);
    if (!url || url.origin !== origin || url.port === "0" || origins.has(origin) ||
        Object.keys(destination).length !== 2 || url.hostname.length > 253 || denied.test(url.hostname) ||
        !/\.[a-z]{2,63}$/.test(url.hostname) ||
        !url.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        typeof address !== "string" || !isIP(address) || address.includes("%") || isPrivateAddress(address) ||
        (pins.has(url.hostname) && pins.get(url.hostname) !== address))
      throw new Error("Invalid private webhook destination");
    webhookTransportFromEnv([origin], false);
    origins.add(origin);
    pins.set(url.hostname, address);
    return { host: url.hostname, port: Number(url.port || 443), address };
  });
}
