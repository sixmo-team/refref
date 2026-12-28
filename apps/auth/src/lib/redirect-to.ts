import {
  authAppReturnPath, callbackPath, checkedCallback, consoleDestination, parseUrl, type ReturnOrigins,
} from "@refref/types";

export function safeRedirectTo(value: string | undefined, config: ReturnOrigins, authOrigin: string): string {
  return consoleDestination(value, config, authOrigin) ?? config.appURL;
}

/** A verification may open a checked Auth callback or invitation, never sign-out. */
export function verifiedCallback(value: string | undefined, authOrigin: string, config: ReturnOrigins) {
  return checkedCallback(value, config, authOrigin);
}

/** Only pass a checked destination. Never copy a form hint, OAuth error or reset token. */
export function authAppHref(to: string, search: string, config: ReturnOrigins, authOrigin: string): string {
  const url = parseUrl(to, authOrigin);
  if (!url || url.origin !== authOrigin) return callbackPath(consoleDestination(to, config, authOrigin));
  if (url.pathname.startsWith("/accept-invitation/") || (url.pathname === "/callback" && url.search)) {
    const checked = checkedCallback(to, config, authOrigin);
    return checked?.slice(authOrigin.length) ?? "/callback";
  }
  if (!/^\/(sign-in|sign-up|forgot-password|reset-link-sent|reset-password|check-email|callback)$/.test(url.pathname))
    return "/callback";
  const values = (url.searchParams.has("redirectTo") ? url.searchParams : new URLSearchParams(search))
    .getAll("redirectTo");
  const next = values.length === 1 ? checkedCallback(values[0], config, authOrigin) : undefined;
  if (!next) return url.pathname;
  const target = new URL(next).origin === authOrigin ? next.slice(authOrigin.length) : next;
  if (url.pathname === "/callback") return authAppReturnPath(target);
  return `${url.pathname}?${new URLSearchParams({ redirectTo: target })}`;
}

/** Check inbound form searches before a plugin gets a chance to use them. */
export function formReturn(
  location: { pathname: string; searchStr: string; hash: string }, config: ReturnOrigins, auth: string,
) {
  const query = new URLSearchParams(location.searchStr);
  const path = location.pathname;
  const reauth = path === "/sign-in" && query.getAll("reauthenticate").length === 1 &&
    query.get("reauthenticate") === "true";
  const values = query.getAll("redirectTo");
  const target = values.length === 1 ? values[0] : undefined;
  const checked = checkedCallback(target, config, auth) ??
    (reauth && target && /^\/(?!\/)/.test(target) ? consoleDestination(config.appURL + target, config, auth) : undefined);
  const redirectTo = checked && new URL(checked).origin === auth ? checked.slice(auth.length) : checked;
  const keep = new URLSearchParams();
  if (redirectTo) keep.set("redirectTo", redirectTo);
  if (reauth) keep.set("reauthenticate", "true");
  const entries = [...keep];
  const clean = !location.hash && entries.length === [...query.keys()].length &&
    entries.every(([key, value]) => query.get(key) === value);
  const replace = clean ? undefined : entries.length ? `${path}?${keep}` : path;
  return { checked, redirectTo, replace };
}
/** Consume an old query hint or new mail fragment once, before the router starts. */
export function takeEmailHint(location: Pick<Location, "href">, history: Pick<History, "state" | "replaceState">) {
  const url = new URL(location.href);
  const invite = /^\/accept-invitation\/[\w-]{1,200}$/.test(url.pathname);
  if (!invite && !/^\/(?:sign-in|sign-up|check-email)\/?$/.test(url.pathname)) return {};
  const hash = new URLSearchParams(url.hash.slice(1));
  const hints = [...url.searchParams.getAll("email"), ...hash.getAll("email")];
  if (!hints.length) return {};
  url.searchParams.delete("email");
  if (hash.has("email")) url.hash = "";
  history.replaceState(history.state, "", url);
  const [email] = hints;
  if (hints.length !== 1 || !email || email.length > 254) return {};
  return invite ? { invitationHint: { path: url.pathname, email } } : { emailHint: email };
}
