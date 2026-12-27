import { createBrowserHistory, createRouter } from "@tanstack/react-router";
import type { AuthAppConfig } from "@refref/types";
import { takeEmailHint } from "./lib/redirect-to";
import { routeTree } from "./routeTree.gen";

export function createAuthRouter(config: AuthAppConfig) {
  let entry = window.location.pathname.replace(/\/$/, "");
  const { invitationHint, emailHint } = takeEmailHint(window.location, window.history);
  let pending = emailHint ?? invitationHint?.email;
  return createRouter({
    // Build history only after removing email from the entry URL.
    history: createBrowserHistory(),
    routeTree,
    context: {
      config,
      // Sign-up can resolve directly to sign-in. Leaving the entry retires the hint, even on Back.
      emailHintFor(pathname: string) {
        const path = pathname.replace(/\/$/, "");
        if (entry === "/sign-up" && path === "/sign-in" &&
            (!config.signInMethods.password || !config.signInMethods.signUp)) entry = path;
        if (path !== entry) pending = undefined;
        return pending;
      },
    },
  });
}
