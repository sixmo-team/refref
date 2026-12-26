import { useState, type FormEvent } from "react";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { Label } from "@refref/ui/components/ui/label";
import { Spinner } from "@refref/ui/components/ui/spinner";
import { useCooldown, verificationMailCooldown } from "@refref/ui/hooks/use-cooldown";
import { authLocalization } from "@refref/ui/lib/auth-ui";
import { authClient } from "../lib/auth-client";
import { prefilledEmail } from "../lib/prefill-email";

/** Request only. Core verifies the link and creates the session in the browser that opens it. */
export function MagicLink({
  callbackURL,
  defaultEmail,
  sharedEmail,
  readOnly,
  disabled,
}: {
  callbackURL: string;
  defaultEmail?: string;
  /** When passwords are enabled the existing email field serves both actions. */
  sharedEmail?: string;
  readOnly?: boolean;
  disabled: boolean;
}) {
  const [email, setEmail] = useState(defaultEmail ?? "");
  const [touched, setTouched] = useState(false);
  const [result, setResult] = useState<"idle" | "pending" | "requested" | "limited" | "failed">("idle");
  const { left, start } = useCooldown(verificationMailCooldown);
  const address = prefilledEmail((sharedEmail ?? email).trim());
  const busy = disabled || result === "pending" || left > 0;
  const invalid = touched && !address;

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!address || busy) return;
    start();
    setResult("pending");
    try {
      const { error } = await authClient.signIn.magicLink({
        email: address,
        callbackURL,
        newUserCallbackURL: callbackURL,
        errorCallbackURL: callbackURL,
      });
      // Account eligibility and delivery failures must look the same as success.
      setResult(error?.status === 429 ? "limited" : "requested");
    } catch {
      setResult("failed");
    }
  }

  return (
    <form className="grid gap-3" method="post" onSubmit={send}>
      {sharedEmail === undefined && (
        <>
          <Label htmlFor="magic-email">Email</Label>
          <Input
            id="magic-email"
            type="email"
            autoComplete="email"
            placeholder={authLocalization.auth.emailPlaceholder}
            required
            maxLength={254}
            value={email}
            readOnly={readOnly}
            disabled={disabled || result === "pending"}
            aria-invalid={invalid}
            aria-describedby={invalid ? "magic-email-error" : undefined}
            onBlur={() => setTouched(true)}
            onChange={(event) => setEmail(event.target.value)}
          />
          {invalid && (
            <p id="magic-email-error" className="text-destructive text-sm">
              {authLocalization.auth.invalidEmail}
            </p>
          )}
        </>
      )}
      <Button
        type="submit"
        variant={sharedEmail === undefined ? "default" : "outline"}
        disabled={busy || !address}
      >
        {result === "pending" && <Spinner />}
        {left > 0 ? `Request another link in ${left} s` : "Email me a sign-in link"}
      </Button>
      {result === "requested" && (
        <p role="status" className="text-muted-foreground text-center text-sm">
          Check your inbox. If you can sign in with this address, you’ll receive a one-time link.
        </p>
      )}
      {(result === "limited" || result === "failed") && (
        <p role="alert" className="text-destructive text-center text-sm">
          {result === "limited"
            ? authLocalization.errors.rateLimited
            : "Could not reach RefRef. Check your connection and try again."}
        </p>
      )}
    </form>
  );
}
