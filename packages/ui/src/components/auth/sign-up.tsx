"use client";

// Local change: RefRef edits this Better Auth UI registry file. Each edit
// has a `Local change:` comment; keep them after a registry update.

import {
  getAdditionalFieldDefaultValues,
  getAdditionalFieldSubmitValues,
  getAuthCallbackURL,
  getAuthLinkURL,
  isPasswordCompromisedError,
  validateStringLength,
} from "@better-auth-ui/core";
import {
  AuthPrompts,
  useAuth,
  useFetchOptions,
  useSignUpEmail,
} from "@better-auth-ui/react";
import { useSignInPending } from "@refref/ui/hooks/use-sign-in-pending";
import { useMemo, useState, type ReactNode } from "react";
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
import { authAppReturnPath } from "@refref/types";
import {
  AuthEmailField,
  getAuthAdditionalFieldValidators,
  useAuthForm,
} from "@refref/ui/components/auth/auth-form";
import { NewPasswordFields } from "@refref/ui/components/auth/password-fields";
import { saveEmailHint, VerificationLink, VERIFY_EMAIL_STORAGE_KEY } from "@refref/ui/components/auth/email-hint";
import {
  AuthMethods,
  type SocialLayout,
} from "@refref/ui/components/auth/provider-buttons";

export type SignUpProps = {
  /** Local change: replaces the default card header. */
  cardHeader?: ReactNode;
  /** Local change: the first value of the email field. */
  defaultEmail?: string;
  className?: string;
  socialLayout?: SocialLayout;
  socialPosition?: "top" | "bottom";
  /**
   * Runs instead of the post-sign-up redirect, but only when the sign-up
   * created an immediately usable session. Email verification still takes
   * priority, and social sign-ups are unaffected.
   */
  onSignUpSuccess?: () => void;
};

/**
 * Renders a sign-up form with name, email, and password fields, optional social provider buttons, and submission handling.
 *
 * Submits credentials to the configured auth client and handles the response:
 * - If email verification is required, shows a notification and navigates to sign-in
 * - On success, refreshes the session and navigates to the configured redirect path
 * - On failure, displays error toasts
 * - Manages a pending state while the request is in-flight
 *
 * @param className - Additional CSS classes applied to the outer container
 * @param socialLayout - Social layout to apply to the component
 * @param socialPosition - Social position to apply to the component
 * @param onSignUpSuccess - Replaces the post-sign-up redirect when the new account is immediately usable
 * @returns The sign-up form React element.
 */
export function SignUp({
  cardHeader,
  defaultEmail,
  className,
  socialLayout,
  socialPosition = "bottom",
  onSignUpSuccess,
}: SignUpProps) {
  const {
    additionalFields,
    authClient,
    basePaths,
    baseURL,
    emailAndPassword,
    localization,
    plugins,
    redirectTo,
    viewPaths,
    navigate,
    Link,
  } = useAuth();

  const { fetchOptions, resetFetchOptions } = useFetchOptions();

  const { mutateAsync: signUpEmail } = useSignUpEmail(authClient, {
    onError: (error) => {
      // The haveIBeenPwned plugin rejects on the password itself,
      // so it belongs against the field rather than in a toast.
      if (isPasswordCompromisedError(error)) {
        setIsCompromised(true);
      }

      form.setFieldValue("password", "");
      form.setFieldValue("confirmPassword", "");
      resetFetchOptions();
    },
    onSuccess: (_data, { email }) => {
      if (emailAndPassword?.requireEmailVerification) {
        // Local change: storage is optional for verification.
        saveEmailHint(VERIFY_EMAIL_STORAGE_KEY, email);
        navigate({
          to: getAuthLinkURL(
            `${basePaths.auth}/${viewPaths.auth.verifyEmail}`,
            redirectTo,
          ),
        });
      } else if (onSignUpSuccess) {
        onSignUpSuccess();
      } else {
        navigate({ to: redirectTo });
      }
    },
  });

  // Local change: shared pending scope, fields and provider layout with sign-in.
  const isPending = useSignInPending();

  const Captcha = plugins.find(
    (plugin) => plugin.captchaComponent,
  )?.captchaComponent;

  const [isCompromised, setIsCompromised] = useState(false);
  const signUpFields = useMemo(
    () => additionalFields?.filter((field) => field.signUp) ?? [],
    [additionalFields],
  );
  const form = useAuthForm({
    defaultValues: {
      additionalFields: getAdditionalFieldDefaultValues(signUpFields),
      confirmPassword: "",
      email: defaultEmail ?? "",
      name: "",
      password: "",
    },
    onSubmit: async ({ value }) => {
      try {
        await signUpEmail({
          name: emailAndPassword?.name === false ? "" : value.name,
          email: value.email.trim(),
          password: value.password,
          ...getAdditionalFieldSubmitValues(
            signUpFields,
            value.additionalFields,
          ),
          // Local change: a destination outside the auth app returns through its
          // callback page, which checks it.
          callbackURL: getAuthCallbackURL(
            baseURL,
            authAppReturnPath(redirectTo),
          ),
          fetchOptions,
        });
      } catch {
        // The mutation reports the error through its configured handler.
      }
    },
  });

  function renderAdditionalFields(position: "above" | "below") {
    return signUpFields.map((configuredField) => {
      if ((configuredField.signUp === "above") !== (position === "above")) return null;
      return (
        <form.AppField
          key={configuredField.name}
          name={`additionalFields.${configuredField.name}`}
          validators={getAuthAdditionalFieldValidators(
            configuredField,
            localization.auth.fieldRequired,
          )}
        >
          {(field) => (
            <field.AuthFormAdditionalField
              field={configuredField}
              isPending={isPending}
              optionalLabel={localization.auth.optional}
            />
          )}
        </form.AppField>
      );
    });
  }

  return (
    <Card className={cn("w-full max-w-sm", className)}>
      <AuthPrompts view="signUp" />
      {cardHeader ?? (
        <CardHeader>
          <CardTitle className="text-xl font-semibold">
            {localization.auth.signUp}
          </CardTitle>
        </CardHeader>
      )}

      <CardContent>
        <AuthMethods
          view="signUp"
          socialLayout={socialLayout}
          socialPosition={socialPosition}
        >
          {emailAndPassword?.enabled && (
            <form.AppForm>
              <form.AuthFormRoot>
                <FieldGroup>
                  {emailAndPassword.name !== false && (
                    <form.AppField
                      name="name"
                      validators={{
                        onChange: ({ value }) =>
                          validateStringLength(value, {
                            requiredMessage: localization.auth.fieldRequired,
                            trim: true,
                          }),
                      }}
                    >
                      {(field) => (
                        <field.AuthFormTextField
                          label={localization.auth.name}
                          type="text"
                          autoComplete="name"
                          placeholder={localization.auth.namePlaceholder}
                          required
                          disabled={isPending}
                        />
                      )}
                    </form.AppField>
                  )}

                  <AuthEmailField form={form} fields={{ email: "email" }} disabled={isPending} />
                  {renderAdditionalFields("above")}
                  <NewPasswordFields
                    form={form}
                    fields={{ password: "password", confirmPassword: "confirmPassword" }}
                    placeholder={localization.auth.passwordPlaceholder}
                    disabled={isPending}
                    compromised={isCompromised}
                    onEdit={() => setIsCompromised(false)}
                  />
                  {renderAdditionalFields("below")}

                  {Captcha && (
                    <div className="flex justify-center">{Captcha}</div>
                  )}

                  <div className="flex flex-col gap-3">
                    <form.AuthFormSubmitButton disabled={isPending}>
                      {localization.auth.signUp}
                    </form.AuthFormSubmitButton>

                    {plugins.flatMap((plugin) =>
                      (plugin.authButtons ?? []).map((AuthButton, index) => (
                        <AuthButton
                          key={`${plugin.id}-${index.toString()}`}
                          view="signUp"
                        />
                      )),
                    )}
                  </div>
                </FieldGroup>
              </form.AuthFormRoot>
            </form.AppForm>
          )}

        </AuthMethods>

        {emailAndPassword?.enabled && (
          <div className="flex flex-col gap-3 items-center w-full mt-4">
            {/* Local change: an unverified person need not register again. */}
            {emailAndPassword.requireEmailVerification && <VerificationLink form={form} />}
            <FieldDescription className="text-center">
              {localization.auth.alreadyHaveAnAccount}{" "}
              <Link
                href={getAuthLinkURL(
                  `${basePaths.auth}/${viewPaths.auth.signIn}`,
                  redirectTo,
                )}
                className="underline underline-offset-4"
              >
                {localization.auth.signIn}
              </Link>
            </FieldDescription>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
