import { useEffect, type ReactNode } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { ForgotPassword } from "@refref/ui/components/auth/forgot-password";
import { ResetLinkSent } from "@refref/ui/components/auth/reset-link-sent";
import { ResetPassword } from "@refref/ui/components/auth/reset-password";
import { SignIn } from "@refref/ui/components/auth/sign-in";
import { SignUp } from "@refref/ui/components/auth/sign-up";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@refref/ui/components/ui/card";
import { cn } from "@refref/ui/lib/utils";
import { newPasswordPlaceholder } from "@refref/ui/lib/auth-ui";
import { prefilledEmail } from "../lib/prefill-email";
import { resetReturn } from "@refref/types";
import { emailCallbackURL } from "../lib/auth-client";
import { MagicLink } from "./magic-link";

/** The RefRef logo above each card, as on the sign-in page of the Console. */
function Logo() {
  return <img src="/logo.svg" alt="RefRef" className="mx-auto mb-4 h-10" />;
}

/** Each Better Auth UI view and the RefRef header shown with it. */
const views = {
  SIGN_IN: {
    View: SignIn,
    title: "Sign in to RefRef",
    description: "Welcome back. Sign in to manage your referral programs.",
  },
  SIGN_UP: {
    View: SignUp,
    title: "Create your RefRef account",
    description: "Set up referral programs for your product.",
  },
  FORGOT_PASSWORD: {
    View: ForgotPassword,
    title: "Reset your password",
    description: "Enter your email, and we send you a link to reset it.",
  },
  RESET_LINK_SENT: { View: ResetLinkSent, title: "Check your email", description: undefined },
  RESET_PASSWORD: {
    View: ResetPassword,
    title: "Choose a new password",
    description: newPasswordPlaceholder,
  },
};

type AuthCardView = keyof typeof views;

/**
 * Names the page in the browser tab, such as "Check your email · RefRef". A
 * title that names RefRef already stays as it is.
 */
function usePageTitle(title: string) {
  useEffect(() => {
    const previous = document.title;
    document.title = title.includes("RefRef") ? title : `${title} · RefRef`;
    return () => {
      document.title = previous;
    };
  }, [title]);
}

/** The width and frame of each card of the auth app. */
const cardClassName = "w-full border px-2 py-6 shadow-lg sm:p-8";

/** A Better Auth UI view with the RefRef header. */
export function AuthCard({
  view,
  defaultEmail,
  allowSignUp,
  magicLinkURL,
  resetRedirect,
}: {
  view: AuthCardView;
  /** The first value of the email field of sign-in and sign-up. */
  defaultEmail?: string;
  allowSignUp?: boolean;
  magicLinkURL?: string;
  resetRedirect?: string;
}) {
  const { View, title, description } = views[view];
  usePageTitle(title);
  return (
    <View
      className={cn(cardClassName, "max-w-md")}
      defaultEmail={defaultEmail}
      allowSignUp={allowSignUp}
      renderMagicLink={magicLinkURL ? (email, disabled) => (
        <MagicLink
          callbackURL={magicLinkURL}
          sharedEmail={email}
          defaultEmail={defaultEmail}
          disabled={disabled}
        />
      ) : undefined}
      resetRedirect={resetRedirect}
      cardHeader={
        <div className="mb-2 text-center">
          <Logo />
          <h1 className="text-2xl font-semibold tracking-tight">
            {title}
          </h1>
          {description && (
            <p className="text-muted-foreground mt-2 text-sm">
              {description}
            </p>
          )}
        </div>
      }
    />
  );
}

const signedOut = getRouteApi("/_signed-out");

/**
 * A sign-in page. The provider of the root layout returns the sign-in to the
 * callback page with the `redirectTo` of the page. Sign-in and sign-up fill
 * in the `email` of the page.
 */
export function SignedOutCard({ view }: { view: AuthCardView }) {
  const { email, redirectTo } = signedOut.useSearch();
  const { config, emailHint } = signedOut.useRouteContext();
  return (
    <AuthCard
      view={view}
      defaultEmail={prefilledEmail(email ?? emailHint)}
      allowSignUp={config.signInMethods.signUp}
      magicLinkURL={view === "SIGN_IN" && config.signInMethods.magicLink
        ? emailCallbackURL(redirectTo, config)
        : undefined}
      resetRedirect={view === "FORGOT_PASSWORD"
        ? resetReturn(redirectTo, config, window.location.origin)
        : undefined}
    />
  );
}

/** The message for an error that core sends back after a sign-in. */
export const signInFailedMessage =
  "The sign-in did not complete, or the sign-in link is not valid or has expired. Try again.";

/** A card for the pages of the auth app that Better Auth UI does not have. */
export function PageCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
}) {
  usePageTitle(title);
  return (
    <Card className={cn(cardClassName, "max-w-md")}>
      <CardHeader className="text-center">
        <Logo />
        <CardTitle className="text-xl">{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      {children && <CardContent className="grid gap-4">{children}</CardContent>}
    </Card>
  );
}
