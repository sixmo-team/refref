import { allowedDestination } from "@refref/types";

// Parse only historical link keys. New codes and native slugs have stricter,
// different creation rules; neither may invalidate a link already in use.
export function historicalKey(raw: string, vanity: boolean) {
  const key = raw.trim();
  if (!(vanity ? /^[A-Za-z0-9_-]{1,128}$/ : /^[A-Za-z0-9]{3,32}$/).test(key)) return null;
  return key.toLowerCase();
}

const reserved = /^(?:name|email|participantid|participant|refcode|refrefhandoff|handoff|to|.*token|.*secret|apikey|authorization)$/;

/** Validate the stored destination, not a deep link supplied by the visitor. */
export function verifiedLandingPage(candidate: unknown, origins: readonly string[]): URL | null {
  if (typeof candidate !== "string" || /[\\\p{Cc}]/u.test(candidate)) return null;
  const page = allowedDestination(candidate, origins);
  if (!page) return null;
  const url = new URL(page);
  if (url.protocol !== "https:" && !/^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)) return null;
  // Inspect hash-router queries as well, including escaped delimiters. Reject
  // ambiguous encodings instead of trying to guess how the shop decodes them.
  let fields: string;
  try { fields = decodeURIComponent(`${url.search}#${url.hash}`); }
  catch { return null; }
  if (/[%][\da-f]{2}|[\\\p{Cc}@]/iu.test(fields)) return null;
  for (const part of fields.split(/[?&#;]/)) {
    const key = part.split("=", 1)[0]!.toLowerCase().replace(/[-_. +\[\]]/g, "");
    if (reserved.test(key) && (part.includes("=") || url.searchParams.has(part))) return null;
  }
  return url;
}

export function partnerDestination(candidate: unknown, origins: readonly string[], code: string): string | null {
  if (!/^[a-z0-9]{3,32}$/.test(code)) return null;
  const url = verifiedLandingPage(candidate, origins);
  if (!url) return null;
  url.searchParams.set("refcode", code);
  return url.href;
}
