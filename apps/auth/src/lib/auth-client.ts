import { createAuthClient } from "better-auth/react";
import { magicLinkClient, organizationClient } from "better-auth/client/plugins";
import {
  callbackPath,
  checkedCallback,
  signInMethodsFromEnv,
  type AuthAppConfig,
} from "@refref/types";
import { coreURLFromEnv } from "./config";

/**
 * The Better Auth client of core, at `/api/auth/*` of `VITE_CORE_URL`. Each
 * request sends the session cookie of core. The organization plugin reads
 * and accepts a Workspace invitation.
 */
export const authClient = createAuthClient({
  baseURL: coreURLFromEnv(import.meta.env),
  fetchOptions: { credentials: "include" },
  plugins: [
    organizationClient(),
    ...(signInMethodsFromEnv(import.meta.env).magicLink ? [magicLinkClient()] : []),
  ],
});

/** Return through Auth, without copying an invitation's email hint into mail. */
export function emailCallbackURL(redirectTo: string | undefined, config: AuthAppConfig) {
  const origin = window.location.origin;
  const target = checkedCallback(redirectTo, config, origin);
  return target?.startsWith(`${origin}/`) ? target : origin + callbackPath(target);
}
