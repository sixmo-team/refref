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
  rawBody: string | Uint8Array,
  { id, timestamp, signature }: RefRefSignatureHeaders,
  secret: string,
  now = new Date(),
) {
  if (!id || !signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (!Number.isSafeInteger(Number(timestamp)) ||
      Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp)) > toleranceSeconds)
    return false;
  if (!secret.startsWith("whsec_")) return false;
  const encoded = secret.slice("whsec_".length);
  const key = Buffer.from(encoded, "base64");
  if (key.length === 0 || key.toString("base64") !== encoded) return false;
  const expected = createHmac("sha256", key)
    .update(`${id}.${timestamp}.`)
    .update(rawBody)
    .digest();
  return signature.split(" ").some((part) => {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(part)) return false;
    const given = Buffer.from(part.slice(3), "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
