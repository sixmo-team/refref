import { createLazyFileRoute, Link } from "@tanstack/react-router";
import { PageCard, signInFailedMessage } from "../components/auth-card";
import { callbackRedirectTo, consoleDestination } from "@refref/types";

export const Route = createLazyFileRoute("/callback")({
  component: function SignInError() {
    const { redirectTo } = Route.useSearch();
    const { config } = Route.useRouteContext();
    return (
      <PageCard title="Sign-in failed" description={signInFailedMessage}>
        <Link
          to="/sign-in"
          search={{ redirectTo: consoleDestination(callbackRedirectTo(redirectTo), config, window.location.origin) }}
          className="text-center text-sm underline"
        >
          Back to sign-in
        </Link>
      </PageCard>
    );
  },
});
