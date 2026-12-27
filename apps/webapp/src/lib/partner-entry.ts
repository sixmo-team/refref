import { checkedCallback, consoleDestination } from "@refref/types";
import { config } from "./config";

const screens = new Map([
  ["sign-in", "sign-in"], ["sign-up", "sign-up"], ["forgot-password", "forgot-password"],
  ["reset-password", "reset-password"], ["email-verification", "check-email"], ["magic-link", "sign-in"],
]);
const invitation = /^\/accept-invitation\/[\w-]{1,200}$/;
const single = (params: URLSearchParams, name: string) => {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : undefined;
};

export function invitationURL(token: string) {
  const path = `/accept-invitation/${token}`;
  return invitation.test(path) ? config.authAppURL + path : undefined;
}

/** Adapt old links, not arbitrary OAuth callbacks. Never forward a spent token or email hint. */
export function authEntry(path: string, search: string, appURL: string) {
  const { authAppURL, signInMethods } = config;
  let screen = screens.get(path);
  if (!screen) return;
  if ((!signInMethods.password && ["sign-up", "forgot-password", "reset-password"].includes(screen)) ||
    (screen === "sign-up" && !signInMethods.signUp)) screen = "sign-in";
  const url = new URL(`/${screen}`, authAppURL);
  const params = new URLSearchParams(search);
  const origins = { appURL, trustedOrigins: [appURL] };
  const redirect = single(params, "redirectTo");
  const callback = single(params, "callbackUrl");
  const value = params.has("callbackUrl")
    ? !params.has("redirectTo") && callback && invitation.test(callback) ? callback : undefined
    : redirect;
  if (value && invitation.test(value) && checkedCallback(value, origins, authAppURL)) {
    url.searchParams.set("redirectTo", value);
  } else if (value) {
    const dest = consoleDestination(/^\/(?!\/)/.test(value) ? appURL + value : value, origins, authAppURL);
    if (dest) url.searchParams.set("redirectTo", dest);
  }
  const token = single(params, "token");
  if (screen === "reset-password" && token && /^[\w-]{1,512}$/.test(token)) url.searchParams.set("token", token);
  return url.href;
}
