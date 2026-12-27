import { useState, type FormEvent } from "react";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { Label } from "@refref/ui/components/ui/label";
import { FieldError, FieldSeparator } from "@refref/ui/components/ui/field";
import { Spinner } from "@refref/ui/components/ui/spinner";
import {
  useCooldown,
  verificationMailCooldown,
} from "@refref/ui/hooks/use-cooldown";
import { getRouteApi, Link, useLocation } from "@tanstack/react-router";
import {
  newPasswordPlaceholder,
  passwordLength,
  socialSignInProviders,
} from "@refref/ui/lib/auth-ui";
import type { AuthAppConfig } from "@refref/types";
import { PageCard, signInFailedMessage } from "./auth-card";
import { authClient, emailCallbackURL } from "../lib/auth-client";
import { pageErrorMessage } from "../lib/localization";
import { MagicLink } from "./magic-link";

const invitation = getRouteApi("/accept-invitation/$invitationId");

/**
 * Sign-in and sign-up on the invitation page. Better Auth accepts an
 * invitation only for its email, so the invited email from the link is
 * filled in and locked. A social sign-in returns to the invitation page,
 * also with an error (`signInError`).
 */
export function InvitationSignIn({
  invitedEmail,
  signInError,
  signInMethods,
  onSignedIn,
}: {
  invitedEmail: string | undefined;
  signInError: string | undefined;
  signInMethods: AuthAppConfig["signInMethods"];
  onSignedIn: () => Promise<void>;
}) {
  const [mode, setMode] = useState<"sign-in" | "sign-up">("sign-in");
  const [email, setEmail] = useState(invitedEmail ?? "");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(
    signInError === undefined ? undefined : signInFailedMessage,
  );
  // Core sent the verification link of a password account. The link opens
  // this invitation again.
  const [linkSent, setLinkSent] = useState(false);
  // Core has just sent the mail when the page shows it.
  const { left: wait, start: startCooldown } = useCooldown(
    verificationMailCooldown,
  );
  const { config } = invitation.useRouteContext();
  const pathname = useLocation({ select: (location) => location.pathname });
  const callbackURL = emailCallbackURL(pathname, config);

  async function run(
    action: () => Promise<{
      error: { code?: string; status?: number } | null;
    }>,
  ) {
    setPending(true);
    setError(undefined);
    try {
      const { error } = await action();
      if (error?.code === "EMAIL_NOT_VERIFIED") showLinkSent();
      else if (error) setError(pageErrorMessage({ code: error.code, status: error.status }));
      return !error;
    } catch {
      setError("Could not reach RefRef. Check your connection and try again.");
      return false;
    } finally {
      setPending(false);
    }
  }

  function showLinkSent() {
    startCooldown();
    setLinkSent(true);
  }

  async function sendAgain() {
    startCooldown();
    await run(() => authClient.sendVerificationEmail({ email, callbackURL }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (mode === "sign-in") {
      if (await run(() => authClient.signIn.email({ email, password, callbackURL })))
        await onSignedIn();
      return;
    }
    // A sign-up answers without a session until the email is verified.
    if (
      await run(() =>
        authClient.signUp.email({ email, password, name, callbackURL }),
      )
    )
      showLinkSent();
  }

  if (linkSent)
    return (
      <PageCard
        title="Check your email"
        description="Open the verification link in your inbox to return to this invitation."
      >
        <FieldError className="text-center">{error}</FieldError>
        <Button
          variant="outline"
          disabled={pending || wait > 0}
          onClick={() => void sendAgain()}
        >
          {wait > 0
            ? `Send the link again in ${wait} s`
            : "Send the link again"}
        </Button>
        <Button
          variant="link"
          onClick={() => {
            setError(undefined);
            setLinkSent(false);
          }}
        >
          Back
        </Button>
      </PageCard>
    );

  return (
    <PageCard
      title="Accept your invitation"
      description={
        `${signInMethods.signUp ? "Sign in or create an account" : "Sign in"} with ${invitedEmail ?? "the invited email"} to accept the invitation.`
      }
    >
      {signInMethods.password && (
        <div className="grid gap-2">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            type="email"
            autoComplete="email"
            maxLength={254}
            value={email}
            readOnly={invitedEmail !== undefined}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
      )}
      {signInMethods.password && (
        <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
          {mode === "sign-up" && (
            <div className="grid gap-2">
              <Label htmlFor="name">Name</Label>
              <Input
                id="name"
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
          )}
          <div className="grid gap-2">
            <div className="flex items-center justify-between">
              <Label htmlFor="password">Password</Label>
              {mode === "sign-in" && (
                <Link
                  to="/forgot-password"
                  search={{ redirectTo: new URL(callbackURL).pathname }}
                  className="text-muted-foreground text-sm hover:underline"
                >
                  Forgot password?
                </Link>
              )}
            </div>
            <Input
              id="password"
              type="password"
              required
              minLength={
                mode === "sign-up" ? passwordLength.minLength : undefined
              }
              maxLength={passwordLength.maxLength}
              placeholder={
                mode === "sign-up" ? newPasswordPlaceholder : undefined
              }
              autoComplete={
                mode === "sign-in" ? "current-password" : "new-password"
              }
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          <FieldError>{error}</FieldError>
          <Button type="submit" disabled={pending}>
            {pending && <Spinner />}
            {mode === "sign-in" ? "Sign in" : "Create account"}
          </Button>
          {signInMethods.signUp && (
            <Button
              type="button"
              variant="link"
              onClick={() => {
                setError(undefined);
                setMode(mode === "sign-in" ? "sign-up" : "sign-in");
              }}
            >
              {mode === "sign-in"
                ? "No account yet? Create one"
                : "Have an account? Sign in"}
            </Button>
          )}
        </form>
      )}
      {signInMethods.magicLink && mode === "sign-in" && (
        <MagicLink
          callbackURL={callbackURL}
          sharedEmail={signInMethods.password ? email : undefined}
          defaultEmail={invitedEmail}
          readOnly={invitedEmail !== undefined}
          disabled={pending}
        />
      )}
      {(signInMethods.password || signInMethods.magicLink) && signInMethods.google && (
        <FieldSeparator className="[&_[data-slot=field-separator-content]]:bg-card">
          or
        </FieldSeparator>
      )}
      {signInMethods.google && socialSignInProviders.map(
        ({ provider, name: providerName, icon: Icon }) => (
          <Button
            key={provider}
            variant="outline"
            disabled={pending}
            onClick={() =>
              void run(() =>
                authClient.signIn.social({
                  provider,
                  callbackURL,
                  errorCallbackURL: callbackURL,
                }),
              )
            }
          >
            <Icon />
            Continue with {providerName}
          </Button>
        ),
      )}
      {!signInMethods.password && <FieldError>{error}</FieldError>}
    </PageCard>
  );
}
