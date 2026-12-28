/*
 * The callback page of the auth app, shared by the auth app, which builds
 * the callback URL of each sign-in method, and core.
 */
import { parseUrl } from "./http-url";

// base64url without padding. A verify route can decode its callback URL one
// more time than a URL parser does, which breaks a percent-encoded `redirectTo` at its first "&" or "#". A base64url
// value has no character that a decode changes.
function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join(
    "",
  );
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/**
 * The page of the auth app that each sign-in method returns to. It checks
 * `redirectTo` and opens the result, so the cross-origin navigation happens
 * there. The value is base64url-encoded; `callbackRedirectTo` reads it.
 */
export const callbackPath = (redirectTo: string | undefined) =>
  redirectTo === undefined
    ? "/callback"
    : `/callback?redirectTo=${toBase64Url(redirectTo)}`;

/**
 * The auth app path that a sign-in opens when it completes: a path of the
 * auth app as it is; any other destination through
 * `callbackPath`, which checks it, and without one the callback page alone.
 * A protocol-relative URL is not a path.
 */
export const authAppReturnPath = (redirectTo: string | undefined) =>
  redirectTo !== undefined && /^\/(?![/\\])/.test(redirectTo)
    ? redirectTo
    : callbackPath(redirectTo);

/** The `redirectTo` of a `callbackPath` URL, or `undefined`. */
export function callbackRedirectTo(
  value: string | undefined,
): string | undefined {
  if (value === undefined || !/^[\w-]*$/.test(value)) return;
  try {
    const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(binary, (char) => char.charCodeAt(0)),
    );
  } catch {
    return;
  }
}

export type ReturnOrigins = { appURL: string; trustedOrigins: readonly string[] };

function destination(value: unknown, authOrigin: string) {
  if (typeof value !== "string" || !value || value.length > 8192 || value !== value.trim() ||
      /%(?:2e|2f|5c|25)/i.test(value.split(/[?#]/, 1)[0] ?? "") ||
      /[\\\p{Cc}]/u.test(value) || /^(?:https?:\/\/[^/?#]*@|\/\/)/i.test(value)) return;
  if (!value.startsWith("/") && !/^https?:\/\/[^/]/i.test(value)) return;
  const url = parseUrl(value, authOrigin);
  if (!url || url.username || url.password || /\/\//.test(url.pathname + url.search + url.hash)) return;
  try {
    if (/[\\\p{Cc}]/u.test(decodeURIComponent(value))) return;
  } catch { return; }
  const keys = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (keys.has(key)) return;
    keys.add(key);
  }
  return { url, size: keys.size };
}

/** Only Console pages may be opened from the OAuth callback, never Auth itself. */
export function consoleDestination(value: unknown, config: ReturnOrigins, authOrigin: string): string | undefined {
  const target = destination(value, authOrigin);
  return target && trustedPage(target.url, value, config, authOrigin);
}

function trustedPage(url: URL, value: unknown, config: ReturnOrigins, authOrigin: string) {
  if (url.origin === authOrigin || !config.trustedOrigins.includes(url.origin)) return;
  const path = decodeURIComponent(url.pathname);
  // Console filters and anchors survive. Do not put credentials, email
  // addresses or a second URL inside a return link, even when escaped.
  const decoded = decodeURIComponent(url.pathname + url.search + url.hash);
  if (/@|\/\/|%[a-f0-9]{2}|(?:^|[?&#;])(?:[\w.-]*(?:token|secret|password)|email|code|key|api[_-]?key|redirect(?:to|_uri)?|next|return(?:to|url)?|callback(?:url)?)=/i.test(decoded)) return;
  if (/^\/(?:callback|(?:api\/)?auth)(?:\/|$)/.test(path)) return;
  if (/^\/participant-portal\/join(?:\/|$)/.test(path) &&
      (url.origin !== config.appURL || value !== url.origin + path ||
        !/^\/participant-portal\/join\/[A-Za-z0-9_-]{1,200}$/.test(path))) return;
  return url.href;
}

/** Relative Auth callbacks are resolved only against the configured Auth app. */
export function checkedCallback(value: unknown, config: ReturnOrigins, authOrigin: string): string | undefined {
  const target = destination(value, authOrigin);
  if (!target) return;
  const { url, size } = target;
  if (url.origin !== authOrigin) return trustedPage(url, value, config, authOrigin);
  if (typeof value !== "string" || value.includes("#") ||
      value.split("?", 1)[0] !== (value.startsWith("/") ? url.pathname : url.origin + url.pathname)) return;
  if (url.pathname === "/callback") {
    if (!size) return url.href;
    const encoded = url.searchParams.get("redirectTo");
    if (size !== 1 || !encoded) return;
    const next = callbackRedirectTo(encoded);
    if (!next || toBase64Url(next) !== encoded || !consoleDestination(next, config, authOrigin)) return;
    return url.href;
  }
  if (!/^\/accept-invitation\/[\w-]{1,200}$/.test(url.pathname)) return;
  if (!size) return url.href;
  const email = url.searchParams.get("email");
  if (size === 1 && email && email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email))
    return url.origin + url.pathname;
}

export function resetReturn(value: unknown, config: ReturnOrigins, authOrigin: string): string {
  const url = new URL("/reset-password", authOrigin);
  const next = checkedCallback(value, config, authOrigin);
  if (next) url.searchParams.set("redirectTo", next);
  return url.href;
}

export function checkedResetReturn(value: unknown, config: ReturnOrigins, authOrigin: string): string | undefined {
  const target = destination(value, authOrigin);
  if (typeof value !== "string" || !target || value.includes("#") ||
      value.split("?", 1)[0] !== `${authOrigin}/reset-password`) return;
  const { url, size } = target;
  if (!size) return url.href;
  const next = url.searchParams.get("redirectTo");
  if (size !== 1 || !checkedCallback(next, config, authOrigin)) return;
  return resetReturn(next, config, authOrigin);
}
