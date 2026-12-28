"use client";

// Local change: RefRef edits this Better Auth UI registry file. Each edit
// has a `Local change:` comment; keep them after a registry update.

import {
  getAuthCallbackURL,
  getAuthErrorCode,
  getAuthLinkURL,
} from "@better-auth-ui/core";

import {
  AuthPrompts,
  useAuth,
  useFetchOptions,
  useSignInEmail,
} from "@better-auth-ui/react";
import type { ReactNode } from "react";

import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@refref/ui/components/ui/card";
import { Checkbox } from "@refref/ui/components/ui/checkbox";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@refref/ui/components/ui/field";
import { useSignInPending } from "@refref/ui/hooks/use-sign-in-pending";
import { CurrentPasswordField } from "@refref/ui/components/auth/password-fields";
import { useSignInContinuation } from "@refref/ui/lib/auth/use-sign-in-continuation";
import { cn } from "@refref/ui/lib/utils";
import { authAppReturnPath } from "@refref/types";
import {
  AuthEmailField,
  useAuthForm,
} from "@refref/ui/components/auth/auth-form";
import { LastUsedBadge } from "@refref/ui/components/auth/last-login-method/last-used-badge";
import {
  AuthMethods,
  type SocialLayout,
} from "@refref/ui/components/auth/provider-buttons";
import { ReauthenticationNotice } from "@refref/ui/components/auth/reauthentication";
import { saveEmailHint, VerificationLink, VERIFY_EMAIL_STORAGE_KEY } from "@refref/ui/components/auth/email-hint";

export type SignInProps = {
  /** Local change: replaces the default card header. */
  cardHeader?: ReactNode;
  /** Local change: the first value of the email field. */
  defaultEmail?: string;
  allowSignUp?: boolean;
  /** Local change: share the password form's email with passwordless sign-in. */
  renderMagicLink?: (email: string | undefined, disabled: boolean) => ReactNode;
  className?: string;
  socialLayout?: SocialLayout;
  socialPosition?: "top" | "bottom";
};

/**
 * Render the sign-in form UI with email/password and social provider options.
 *
 * @param className - Optional additional container class names
 * @param socialLayout - Layout style for social provider buttons
 * @param socialPosition - Position of social provider buttons; `"top"` or `"bottom"`. Defaults to `"bottom"`.
 * @returns The rendered sign-in UI as a JSX element
 */
export function SignIn({
  cardHeader,
  defaultEmail,
  allowSignUp = true,
  renderMagicLink,
  className,
  socialLayout,
  socialPosition = "bottom",
}: SignInProps) {
  const {
    authClient,
    baseURL,
    basePaths,
    emailAndPassword,
    localization,
    plugins,
    redirectTo,
    viewPaths,
    navigate,
    Link,
  } = useAuth();

  const { fetchOptions, resetFetchOptions } = useFetchOptions();
  const continueSignIn = useSignInContinuation();

  const { mutateAsync: signInEmail, isPending: signInEmailPending } =
    useSignInEmail(authClient, {
      onError: (error, { email }) => {
        form.setFieldValue("password", "");

        // Local change: share the SDK's error decoder with the error toaster.
        if (getAuthErrorCode(error) === "EMAIL_NOT_VERIFIED") {
          // Local change: the resend page also works without storage.
          saveEmailHint(VERIFY_EMAIL_STORAGE_KEY, email);
          navigate({
            to: getAuthLinkURL(
              `${basePaths.auth}/${viewPaths.auth.verifyEmail}`,
              redirectTo,
            ),
          });
        }

        resetFetchOptions();
      },
      onSuccess: ({ redirect }) => {
        // Local change: Better Auth already started the callback document navigation.
        // A competing SPA transition can cancel it before the callback loads.
        if (!redirect) continueSignIn();
      },
    });

  // Local change: shared pending scope, fields and provider layout with sign-up.
  const isPending = useSignInPending();

  const Captcha = plugins.find(plugin => !!plugin.captchaComponent)?.captchaComponent;

  const form = useAuthForm({
    defaultValues: {
      email: defaultEmail ?? "",
      password: "",
      rememberMe: false,
    },
    onSubmit: async ({ value }) =>
      await signInEmail({
        email: value.email,
        password: value.password,
        ...(emailAndPassword.rememberMe
          ? { rememberMe: value.rememberMe }
          : {}),
        // Local change: the verification mail that a sign-in with an unverified
        // email sends returns through the callback page of the auth app.
        callbackURL: getAuthCallbackURL(baseURL, authAppReturnPath(redirectTo)),
        fetchOptions,
      }),
  });

  return (
    <Card className={cn("w-full max-w-sm", className)}>
      <AuthPrompts view="signIn" />
      <ReauthenticationNotice />
      {cardHeader ?? (
        <CardHeader>
          <CardTitle className="text-xl font-semibold">
            {localization.auth.signIn}
          </CardTitle>
        </CardHeader>
      )}

      <CardContent>
        <AuthMethods
          view="signIn"
          socialLayout={socialLayout}
          socialPosition={socialPosition}
          hasMagicLink={!!renderMagicLink}
        >
          {emailAndPassword.enabled && (
            <form.AppForm>
              <form.AuthFormRoot>
                <FieldGroup>
                  <AuthEmailField form={form} fields={{ email: "email" }} disabled={isPending} />
                  <CurrentPasswordField form={form} fields={{ password: "password" }} disabled={isPending} />

                  {emailAndPassword.rememberMe && (
                    <form.AppField name="rememberMe">
                      {(field) => (
                        <Field className="my-1">
                          <div className="flex items-center gap-3">
                            <Checkbox
                              id="rememberMe"
                              name={field.name}
                              checked={field.state.value}
                              disabled={isPending}
                              onCheckedChange={(checked) =>
                                field.handleChange(checked === true)
                              }
                            />

                            <FieldLabel
                              htmlFor="rememberMe"
                              className="cursor-pointer text-sm font-normal"
                            >
                              {localization.auth.rememberMe}
                            </FieldLabel>
                          </div>
                        </Field>
                      )}
                    </form.AppField>
                  )}

                  {Captcha && (
                    <div className="flex justify-center">{Captcha}</div>
                  )}

                  <div className="flex flex-col gap-3">
                    <form.AuthFormSubmitButton
                      isPending={signInEmailPending}
                      className="relative overflow-visible"
                      disabled={isPending}
                    >
                      {localization.auth.signIn}

                      <LastUsedBadge method="email" floating />
                    </form.AuthFormSubmitButton>

                    {plugins.flatMap((plugin) =>
                      (plugin.authButtons ?? []).map((AuthButton, index) => (
                        <AuthButton
                          key={`${plugin.id}-${index.toString()}`}
                          view="signIn"
                        />
                      )),
                    )}
                  </div>
                </FieldGroup>
              </form.AuthFormRoot>
            </form.AppForm>
          )}

          {/* Local change: a separate submit action must not validate or send a password. */}
          {renderMagicLink && (emailAndPassword.enabled ? (
            <form.Subscribe selector={(state) => state.values.email}>
              {(email) => renderMagicLink(email, isPending)}
            </form.Subscribe>
          ) : renderMagicLink(undefined, isPending))}

        </AuthMethods>

        <div className="flex flex-col gap-3 items-center w-full mt-4">
          {emailAndPassword.enabled && emailAndPassword.forgotPassword && (
            <Link
              href={`${basePaths.auth}/${viewPaths.auth.forgotPassword}`}
              className="self-center text-sm underline-offset-4 hover:underline"
            >
              {localization.auth.forgotPasswordLink}
            </Link>
          )}
          {/* Local change: allow a verification request without a password. */}
          {emailAndPassword.enabled && emailAndPassword.requireEmailVerification && (
            <VerificationLink form={form} />
          )}

          {allowSignUp && emailAndPassword.enabled && (
            <FieldDescription className="text-center">
              {localization.auth.needToCreateAnAccount}{" "}
              <Link
                href={`${basePaths.auth}/${viewPaths.auth.signUp}`}
                className="underline underline-offset-4"
              >
                {localization.auth.signUp}
              </Link>
            </FieldDescription>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
