import { callbackRedirectTo, checkedCallback, type ReturnOrigins } from "@refref/types";

/** A checked destination may suppress a personal Workspace, never grant roles. */
export function isConsoleSignup(value: unknown, config: ReturnOrigins, authOrigin: string) {
  const checked = checkedCallback(value, config, authOrigin);
  if (!checked) return false;
  const landing = new URL(checked);
  const encoded = landing.origin === authOrigin && landing.pathname === "/callback"
    ? landing.searchParams.get("redirectTo") : null;
  // checkedCallback has already validated the decoded return on its exact origin.
  const target = encoded ? new URL(callbackRedirectTo(encoded)!) : landing;
  return !/^\/participant-portal(?:\/|$)/.test(decodeURIComponent(target.pathname));
}
