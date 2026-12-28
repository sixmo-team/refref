import { useState } from "react";
import { createLazyFileRoute, useRouter } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import { FieldError } from "@refref/ui/components/ui/field";
import { Spinner } from "@refref/ui/components/ui/spinner";
import { PageCard } from "../../components/auth-card";
import { InvitationSignIn } from "../../components/invitation-sign-in";
import { authClient } from "../../lib/auth-client";
import { pageErrorMessage } from "../../lib/localization";
import { prefilledEmail } from "../../lib/prefill-email";

export const Route = createLazyFileRoute("/accept-invitation/$invitationId")({
  component: InvitationPage,
});

function InvitationPage() {
  const router = useRouter();
  const state = Route.useLoaderData();
  const { email, error } = Route.useSearch();
  const { config, emailHint } = Route.useRouteContext();
  const { invitationId } = Route.useParams();
  const [accountSwitch, setAccountSwitch] = useState<"idle" | "pending" | "failed">("idle");

  async function switchAccount() {
    setAccountSwitch("pending");
    try {
      const { error } = await authClient.signOut();
      if (error) return setAccountSwitch("failed");
      await router.invalidate();
      setAccountSwitch("idle");
    } catch {
      setAccountSwitch("failed");
    }
  }

  if ("unavailable" in state)
    return (
      <PageCard title="Could not load the invitation" description="Check your connection and try again.">
        <Button onClick={() => void router.invalidate()}>Try again</Button>
      </PageCard>
    );
  // The loader reads the invitation again with the new session.
  if (!state.signedIn)
    return (
      <InvitationSignIn
        key={invitationId}
        invitedEmail={prefilledEmail(emailHint ?? email)}
        signInError={error}
        signInMethods={config.signInMethods}
      />
    );

  if (!state.invitation) {
    const useAnotherAccount = (
      <Button
        key="sign-out"
        variant={state.notRecipient ? "default" : "outline"}
        disabled={accountSwitch === "pending"}
        onClick={() => void switchAccount()}
      >
        Use another account
      </Button>
    );
    const openRefRef = (
      <Button
        key="open"
        variant={state.notRecipient ? "outline" : "default"}
        nativeButton={false}
        render={<a href={config.appURL} />}
      >
        Open RefRef
      </Button>
    );
    return (
      <PageCard
        title="Invitation not available"
        description={<span role="alert">
          {state.notRecipient
            ? "This invitation is for another email address."
            : "This invitation was already accepted, has expired, or was cancelled. Ask the person who invited you for a new one."}
          {" "}You are signed in as {state.email}.
          {accountSwitch === "failed" && " Could not switch accounts. Check your connection and try again."}
        </span>}
      >
        {/* For another email, signing in again is the way forward. */}
        {state.notRecipient
          ? [useAnotherAccount, openRefRef]
          : [openRefRef, useAnotherAccount]}
      </PageCard>
    );
  }

  return (
    <InvitationAcceptance
      invitation={state.invitation}
      appURL={config.appURL}
    />
  );
}

/**
 * Accepts the invitation. Better Auth makes the inviting Workspace the
 * active Workspace, and the webapp root opens.
 */
function InvitationAcceptance({
  invitation,
  appURL,
}: {
  invitation: {
    id: string;
    role: string;
    organizationName: string;
    inviterEmail: string;
  };
  appURL: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  async function accept() {
    setPending(true);
    setError(undefined);
    try {
      const { error } = await authClient.organization.acceptInvitation({
        invitationId: invitation.id,
      });
      if (!error) return window.location.assign(appURL);
      setError(pageErrorMessage(error));
    } catch {
      setError("Could not reach RefRef. Check your connection and try again.");
    }
    setPending(false);
  }

  return (
    <PageCard
      title="Accept the invitation"
      description={
        <>
          {invitation.inviterEmail} invites you to join{" "}
          <strong>{invitation.organizationName}</strong> as {invitation.role}.
        </>
      }
    >
      <FieldError>{error}</FieldError>
      <Button disabled={pending} onClick={() => void accept()}>
        {pending && <Spinner />}
        Accept
      </Button>
    </PageCard>
  );
}
