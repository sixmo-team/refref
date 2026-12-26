import { useEffect, useState, type FormEvent } from "react";
import { createLazyFileRoute, Link } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { Label } from "@refref/ui/components/ui/label";
import { useCooldown, verificationMailCooldown } from "@refref/ui/hooks/use-cooldown";
import { PageCard } from "../components/auth-card";
import { authClient, emailCallbackURL } from "../lib/auth-client";
import { prefilledEmail } from "../lib/prefill-email";

export const Route = createLazyFileRoute("/check-email")({ component: CheckEmail });

function CheckEmail() {
  const search = Route.useSearch();
  const { config, emailHint } = Route.useRouteContext();
  const callbackURL = emailCallbackURL(search.redirectTo, config);
  const [email, setEmail] = useState(() => {
    const fallback = prefilledEmail(emailHint) ?? "";
    try {
      return prefilledEmail(search.email)
        ?? prefilledEmail(sessionStorage.getItem("better-auth-ui.verify-email") ?? undefined)
        ?? fallback;
    } catch {
      return prefilledEmail(search.email) ?? fallback;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.removeItem("better-auth-ui.verify-email");
    } catch {
      // Storage is optional; the form also accepts a new address.
    }
  }, []);
  const { left: wait, start } = useCooldown(verificationMailCooldown);
  const [result, setResult] = useState<"idle" | "pending" | "requested" | "failed">("idle");
  const back = (
    <Link
      to="/sign-in"
      search={{ redirectTo: callbackURL === `${window.location.origin}/callback`
        ? undefined
        : callbackURL.slice(window.location.origin.length) }}
      className="text-center text-sm underline"
    >
      Back to sign-in
    </Link>
  );
  if (!config.signInMethods.password)
    return <PageCard title="Password sign-in is disabled">{back}</PageCard>;
  async function send(event: FormEvent) {
    event.preventDefault();
    const address = prefilledEmail(email.trim());
    if (!address || wait || result === "pending") return;
    start();
    setResult("pending");
    try {
      const { error } = await authClient.sendVerificationEmail({ email: address, callbackURL });
      setResult(error?.status === 429 ? "failed" : "requested");
    } catch { setResult("failed"); }
  }
  return (
    <PageCard title="Check your email" description="Open your verification link or request a new one below.">
      <form className="grid gap-3" method="post" onSubmit={send}>
        <Label htmlFor="verification-email">Email</Label>
        <Input id="verification-email" type="email" name="email" autoComplete="email" required maxLength={254}
          value={email} onChange={(event) => setEmail(event.target.value)} />
        <Button type="submit" disabled={wait > 0 || !prefilledEmail(email.trim()) || result === "pending"}>
          {wait > 0 ? `Request another link in ${wait} s` : "Request verification link"}
        </Button>
        {result === "requested" && <p role="status">If this account needs verification, check your inbox.</p>}
        {result === "failed" && <p role="alert">Could not request the link. Try again in a minute.</p>}
      </form>
      {back}
    </PageCard>
  );
}
