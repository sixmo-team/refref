import { createHmac, timingSafeEqual } from "node:crypto";

/** A signature older or newer than this is refused, against replays. */
const toleranceSeconds = 300;

/** The Standard Webhooks headers of a delivery. */
export interface RefRefSignatureHeaders {
  id: string | null;
  timestamp: string | null;
  signature: string | null;
}

/**
 * Whether the Standard Webhooks headers sign `rawBody` with `secret`, within
 * five minutes of `now`. The signed text is
 * `<webhook-id>.<webhook-timestamp>.<raw body>`, and the HMAC-SHA256 key is
 * the base64 text after `whsec_`. During a secret rotation,
 * `webhook-signature` has one `v1,<base64>` for each active secret.
 */
export function verifyRefRefSignature(
  rawBody: string,
  { id, timestamp, signature }: RefRefSignatureHeaders,
  secret: string,
  now = new Date(),
) {
  if (!id || !signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > toleranceSeconds)
    return false;
  if (!secret.startsWith("whsec_")) return false;
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key)
    .update(`${id}.${timestamp}.${rawBody}`)
    .digest();
  return signature.split(" ").some((part) => {
    if (!part.startsWith("v1,")) return false;
    const given = Buffer.from(part.slice(3), "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
