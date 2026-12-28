import type { WebhookTransport } from "./webhooks.js";

export class InvalidWebhookOrigin extends Error {}

/** An origin grants an endpoint, not a DNS suffix or a URL prefix. */
export function webhookTransportFromEnv(
  origins: readonly string[],
  allowPrivateTargets: boolean,
): WebhookTransport {
  const allowedOrigins = new Set<string>();
  for (const origin of origins) {
    const url = URL.parse(origin);
    if (
      !url ||
      !/^https?:\/\/[^\s/\\?#*,@%]+\/?$/i.test(origin) ||
      (url.protocol !== "https:" &&
        !(allowPrivateTargets && url.origin === "http://acme:3003"))
    ) {
      throw new InvalidWebhookOrigin("Invalid WEBHOOK_ALLOWED_ORIGINS");
    }
    allowedOrigins.add(url.origin);
  }
  return { allowedOrigins, allowPrivateTargets };
}

/** Checked again by the sender: authorization may change while a job is queued. */
export function webhookOriginAllowed(url: URL, transport: WebhookTransport) {
  return (
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.protocol === "https:" ||
      (transport.allowPrivateTargets && url.protocol === "http:")) &&
    transport.allowedOrigins.has(url.origin)
  );
}
