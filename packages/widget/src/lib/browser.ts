import { parseUrl } from "@refref/types";

export const privateRequest = {
  credentials: "omit",
  redirect: "error",
  referrerPolicy: "no-referrer",
} as const;

/** Credential endpoints are canonical origins, not arbitrary URL bases.
 * Only local test receivers may use plain HTTP. */
export function apiOrigin(value: string | undefined): string {
  const url = typeof value === "string" ? parseUrl(value) : null;
  if (url && (value === url.origin || value === `${url.origin}/`) &&
      (url.protocol === "https:" || (url.protocol === "http:" &&
        /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)))) return url.origin;
  throw new TypeError("RefRef requires a trusted API origin");
}

/** B has a fixed API origin. The old F /tracking default belongs to the
 * installation page, not to an arbitrary shop loading a third-party script. */
export function classicBase(
  apiUrl: string | undefined,
  directOrigin: string | undefined,
  pageOrigin: string,
  scriptOrigin: string | null,
): string {
  const base = apiUrl === undefined ? directOrigin : apiUrl;
  if (base === undefined || base === "/tracking" || base === "/tracking/") {
    if (base === undefined && scriptOrigin !== pageOrigin)
      throw new TypeError("RefRef requires apiUrl without a same-origin script");
    return `${apiOrigin(pageOrigin)}/tracking`;
  }
  if (typeof base === "string" && /^https?:\/\/[^/]+\/tracking\/?$/.test(base))
    return `${apiOrigin(base.replace(/\/tracking\/?$/, ""))}/tracking`;
  return apiOrigin(base);
}

export function referralCode(search: string, cookies: () => string): string | undefined {
  const fresh = new URLSearchParams(search).get("refcode");
  if (fresh) return fresh;
  try {
    const value = /(?:^|;\s*)refref-refcode=([^;]+)/.exec(cookies())?.[1];
    return value ? decodeURIComponent(value) : undefined;
  } catch (error) {
    if (error instanceof URIError || (error instanceof DOMException && error.name === "SecurityError")) return undefined;
    throw error;
  }
}
