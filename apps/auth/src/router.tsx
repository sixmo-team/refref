import { createBrowserHistory, createRouter } from "@tanstack/react-router";
import type { AuthAppConfig } from "@refref/types";
import { takeEmailHint } from "./lib/redirect-to";
import { routeTree } from "./routeTree.gen";

export function createAuthRouter(config: AuthAppConfig) {
  const entry = window.location.pathname.replace(/\/$/, "");
  const { invitationHint, emailHint } = takeEmailHint(window.location, window.history);
  let pending = emailHint;
  return createRouter({
    // Build history only after removing email from the entry URL.
    history: createBrowserHistory(),
    routeTree,
    context: {
      config,
      invitationHint,
      // Same-page cleanup redirects retain the hint. Leaving retires it, even on Back.
      emailHintFor(pathname: string) {
        if (pathname.replace(/\/$/, "") !== entry) pending = undefined;
        return pending;
      },
    },
  });
}
