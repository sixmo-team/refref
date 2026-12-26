import {
  authAppReturnPath, callbackPath, checkedCallback, consoleDestination, type ReturnOrigins,
} from "@refref/types";

const ORIGIN = "https://redirect.invalid";

export function safeRedirectTo(value: string | undefined, config: ReturnOrigins, authOrigin: string): string {
  return consoleDestination(value, config, authOrigin) ?? config.appURL;
}

/** A verification may open a checked Auth callback or invitation, never sign-out. */
export function verifiedCallback(value: string | undefined, authOrigin: string, config: ReturnOrigins) {
  return checkedCallback(value, config, authOrigin);
}

/** The auth app never propagates errors, reset tokens or arbitrary query fields. */
export function authAppHref(to: string, current: { pathname: string; search: string }): string {
  const path = authAppReturnPath(to);
  const url = new URL(path, ORIGIN);
  const search = new URLSearchParams(current.search);
  const redirect = search.getAll("redirectTo");
  if (url.pathname === "/callback") {
    if (!url.search && redirect.length === 1) return callbackPath(redirect[0]);
    return path;
  }
  const hasQuery = url.searchParams.size > 0;
  if (!url.searchParams.has("redirectTo") && redirect.length === 1) url.searchParams.set("redirectTo", redirect[0]!);
  if (!hasQuery && ["/sign-in", "/sign-up", "/check-email"].includes(url.pathname) &&
      !url.searchParams.has("email") && search.getAll("email").length === 1)
    url.searchParams.set("email", search.get("email")!);
  return url.pathname + url.search + url.hash;
}
