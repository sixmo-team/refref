"use client";

// Local change: RefRef edits this Better Auth UI registry file. Each edit
// has a `Local change:` comment; keep them after a registry update.

import {
  getAuthErrorCode,
  getAuthLinkURL,
  isPasswordCompromisedError,
} from "@better-auth-ui/core";
import { useAuth, useResetPassword } from "@better-auth-ui/react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";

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
import { useAuthForm } from "@refref/ui/components/auth/auth-form";
import { NewPasswordFields } from "@refref/ui/components/auth/password-fields";

export type ResetPasswordProps = {
  /** Local change: replaces the default card header. */
  cardHeader?: ReactNode;
  className?: string;
};

/**
 * Render a password reset form that validates the reset token from the URL, accepts a new password (and optional confirmation), and submits it to the auth client.
 *
 * The component checks for a `token` query parameter on mount and, if missing, shows an error toast and navigates to the sign-in page. It exposes per-field validation messages, toggles for password visibility, and disables inputs while the reset request is pending.
 *
 * @returns The password reset form UI ready to be mounted in the app layout.
 */
export function ResetPassword({ cardHeader, className }: ResetPasswordProps) {
  const {
    authClient,
    basePaths,
    localization,
    navigate,
    redirectTo,
    viewPaths,
    Link,
  } = useAuth();
  const signInURL = getAuthLinkURL(
    `${basePaths.auth}/${viewPaths.auth.signIn}`,
    redirectTo,
  );

  const { mutateAsync: resetPassword, isPending } = useResetPassword(
    authClient,
    {
      onError: (error) => {
        // Local change: an expired or rejected token cannot be retried.
        if (getAuthErrorCode(error) === "INVALID_TOKEN") {
          navigate({ to: signInURL });
          return;
        }
        // The haveIBeenPwned plugin rejects on the password itself, so it
        // belongs against the field rather than in a toast.
        if (isPasswordCompromisedError(error)) {
          setIsCompromised(true);
        }
      },
      onSuccess: () => {
        toast.success(localization.auth.passwordResetSuccess);
        navigate({ to: signInURL });
      },
    },
  );

  const [isCompromised, setIsCompromised] = useState(false);

  // Local change: read the live URL both on entry and when submitting.
  const readToken = useCallback(() => {
    const token = new URLSearchParams(window.location.search).get("token");
    if (!token) {
      toast.error(localization.auth.invalidResetPasswordToken);
      navigate({ to: signInURL });
    }
    return token;
  }, [localization.auth.invalidResetPasswordToken, navigate, signInURL]);

  useEffect(() => {
    readToken();
  }, [readToken]);

  const form = useAuthForm({
    defaultValues: { confirmPassword: "", password: "" },
    onSubmit: async ({ value }) => {
      const token = readToken();
      if (!token) return;

      try {
        await resetPassword({ token, newPassword: value.password });
      } catch {
        // The mutation reports the error through its configured handler.
      }
    },
  });

  return (
    <Card className={cn("w-full max-w-sm", className)}>
      {cardHeader ?? (
        <CardHeader>
          <CardTitle className="text-xl font-semibold">
            {localization.auth.resetPassword}
          </CardTitle>
        </CardHeader>
      )}

      <CardContent>
        <form.AppForm>
          <form.AuthFormRoot>
            <FieldGroup>
              <NewPasswordFields
                form={form}
                fields={{ password: "password", confirmPassword: "confirmPassword" }}
                placeholder={localization.auth.newPasswordPlaceholder}
                disabled={isPending}
                compromised={isCompromised}
                onEdit={() => setIsCompromised(false)}
              />

              <div className="flex flex-col gap-3">
                <form.AuthFormSubmitButton disabled={isPending}>
                  {localization.auth.resetPassword}
                </form.AuthFormSubmitButton>
              </div>
            </FieldGroup>
          </form.AuthFormRoot>
        </form.AppForm>

        <div className="flex flex-col gap-3 items-center w-full mt-4">
          <FieldDescription className="text-center">
            {localization.auth.rememberYourPassword}{" "}
            <Link
              href={signInURL}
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
