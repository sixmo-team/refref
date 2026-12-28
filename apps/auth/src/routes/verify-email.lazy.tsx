import { useEffect, useRef, useState } from "react";
import { createLazyFileRoute, Link } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import { PageCard } from "../components/auth-card";
import { authClient } from "../lib/auth-client";
import { verifiedCallback } from "../lib/redirect-to";

export const Route = createLazyFileRoute("/verify-email")({
  component: VerifyEmail,
});

function VerifyEmail() {
  const { token, callbackURL } = Route.useSearch();
  const { config } = Route.useRouteContext();
  const [result, setResult] = useState<"pending" | "verified" | "failed" | "unavailable">(
    token ? "pending" : "failed",
  );
  // A token works once: a change of email address fails the second time.
  const sent = useRef(false);
  const next = verifiedCallback(callbackURL, window.location.origin, config);

  useEffect(() => {
    if (!token || sent.current) return;
    sent.current = true;
    void authClient.verifyEmail({ query: { token } }).then(({ error }) => {
      if (error) return setResult(error.status === 429 || error.status >= 500 ? "unavailable" : "failed");
      // The callback page checks its `redirectTo` and opens it.
      if (next) return window.location.replace(next);
      setResult("verified");
    }, () => setResult("unavailable"));
  }, [token, next]);

  if (result === "pending")
    return <PageCard title="Confirming your email address" />;
  if (result === "unavailable")
    return (
      <PageCard title="Could not confirm your email address" description="Check your connection or try again in a minute.">
        <Button onClick={() => window.location.reload()}>Try again</Button>
      </PageCard>
    );
  if (result === "failed")
    return (
      <PageCard
        title="This link no longer works"
        description="The link is not valid or has expired. Sign in to get a new link. For a change of email address, request a new link in your account settings."
      >
        <Button nativeButton={false} render={<Link to="/sign-in" search={{ redirectTo: next }} replace />}>
          Sign in
        </Button>
      </PageCard>
    );
  return (
    <PageCard
      title="Email address confirmed"
      description="Your RefRef account uses this email address."
    >
      <Button nativeButton={false} render={<a href={config.appURL} />}>
        Open RefRef
      </Button>
    </PageCard>
  );
}
