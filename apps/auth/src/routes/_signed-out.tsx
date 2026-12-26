import { createFileRoute, redirect } from "@tanstack/react-router";
import { authClient } from "../lib/auth-client";
import { formReturn } from "../lib/redirect-to";

/** The sign-in pages of a sign-in method that the build can turn off. */
const requiredMethod: Partial<Record<string, "password">> = {
  "/sign-up": "password",
  "/forgot-password": "password",
  "/reset-link-sent": "password",
};

/**
 * The sign-in pages. `redirectTo` is the page to open after sign-in; the
 * callback page checks it. `email` is an email that sign-in and sign-up fill
 * in; it stays in the auth app. A page of a sign-in method that the build
 * turns off opens sign-in. A signed-in user goes to
 * the checked return page, falling back to the webapp root.
 */
export const Route = createFileRoute("/_signed-out")({
  validateSearch: (search): { redirectTo?: string; email?: string } => ({
    redirectTo:
      typeof search.redirectTo === "string" ? search.redirectTo : undefined,
    email: typeof search.email === "string" ? search.email : undefined,
  }),
  beforeLoad: async ({ context, location }) => {
    const { checked, redirectTo, replace } = formReturn(location, context.config, window.location.origin);
    const method = requiredMethod[location.pathname.replace(/\/$/, "")];
    if (method && (!context.config.signInMethods[method] ||
      (location.pathname.replace(/\/$/, "") === "/sign-up" && !context.config.signInMethods.signUp)))
      redirect({
        to: "/sign-in",
        search: { redirectTo },
        replace: true,
        throw: true,
      });
    if (replace) redirect({ href: replace, replace: true, throw: true });
    const { data } = await authClient.getSession();
    if (data)
      redirect({
        href: checked ?? context.config.appURL,
        replace: true,
        throw: true,
      });
  },
});
