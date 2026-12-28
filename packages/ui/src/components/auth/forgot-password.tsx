"use client";

// Local change: RefRef edits this Better Auth UI registry file. Each edit
// has a `Local change:` comment; keep them after a registry update.

import type { ReactNode } from "react";

import { getViewURL } from "@better-auth-ui/core";
import {
  useAuth,
  useFetchOptions,
  useRequestPasswordReset,
} from "@better-auth-ui/react";

import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@refref/ui/components/ui/card";
import {
  FieldDescription,
  FieldGroup,
} from "@refref/ui/components/ui/field";
import { cn } from "@refref/ui/lib/utils";
import { AuthEmailField, useAuthForm } from "@refref/ui/components/auth/auth-form";
import { RESET_LINK_SENT_STORAGE_KEY } from "@refref/ui/components/auth/reset-link-sent";
import { saveEmailHint } from "@refref/ui/components/auth/email-hint";

export type ForgotPasswordProps = {
  /** Local change: replaces the default card header. */
  cardHeader?: ReactNode;
  resetRedirect?: string;
  className?: string;
};

/**
 * Render a card-based "Forgot Password" form that sends a password-reset email.
 *
 * The form displays an email input, submit button, and a link back to sign-in.
 * After a successful request the reset-link-sent view can offer to open the
 * user's email provider if the browser allowed the address to be stored.
 *
 * @param className - Optional additional CSS class names applied to the card
 * @returns The forgot-password form UI as a JSX element
 */
export function ForgotPassword({ cardHeader, className, resetRedirect }: ForgotPasswordProps) {
  const {
    authClient,
    baseURL,
    basePaths,
    localization,
    navigate,
    plugins,
    viewPaths,
    Link,
  } = useAuth();

  const { fetchOptions, resetFetchOptions } = useFetchOptions();

  const { mutateAsync: requestPasswordReset, isPending } =
    useRequestPasswordReset(authClient, {
      onError: () => {
        resetFetchOptions();
      },
      onSuccess: (_data, { email }) => {
        // Local change: storage must not block the confirmation page.
        saveEmailHint(RESET_LINK_SENT_STORAGE_KEY, email);
        navigate({ to: `${basePaths.auth}/${viewPaths.auth.resetLinkSent}` });
      },
    });

  const form = useAuthForm({
    defaultValues: { email: "" },
    onSubmit: async ({ value }) =>
      await requestPasswordReset({
        email: value.email,
        redirectTo: resetRedirect ?? getViewURL(
          baseURL,
          basePaths.auth,
          viewPaths.auth.resetPassword,
        ),
        fetchOptions,
      }),
  });

  const Captcha = plugins.find(
    (plugin) => plugin.captchaComponent,
  )?.captchaComponent;

  return (
    <Card className={cn("w-full max-w-sm", className)}>
      {cardHeader ?? (
        <CardHeader>
          <CardTitle className="text-xl font-semibold">
            {localization.auth.forgotPassword}
          </CardTitle>
        </CardHeader>
      )}

      <CardContent>
        <form.AppForm>
          <form.AuthFormRoot>
            <FieldGroup>
              {/* Local change: share the sign-in email validator and native constraints. */}
              <AuthEmailField form={form} fields={{ email: "email" }} disabled={isPending} />

              {Captcha && <div className="flex justify-center">{Captcha}</div>}

              <div className="flex flex-col gap-3">
                <form.AuthFormSubmitButton
                  isPending={isPending}
                  disabled={isPending}
                >
                  {localization.auth.sendResetLink}
                </form.AuthFormSubmitButton>
              </div>
            </FieldGroup>
          </form.AuthFormRoot>
        </form.AppForm>

        <div className="flex flex-col gap-3 items-center w-full mt-4">
          <FieldDescription className="text-center">
            {localization.auth.rememberYourPassword}{" "}
            <Link
              href={`${basePaths.auth}/${viewPaths.auth.signIn}`}
              className="underline underline-offset-4"
            >
              {localization.auth.signIn}
            </Link>
          </FieldDescription>
        </div>
      </CardContent>
    </Card>
  );
}
