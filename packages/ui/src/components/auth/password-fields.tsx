"use client";

import { validateMatchingValue, validateStringLength } from "@better-auth-ui/core";
import { useAuth } from "@better-auth-ui/react";
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import {
  AuthFormFieldError,
  isAuthFormFieldInvalid,
  useFieldContext,
  withAuthFieldGroup,
} from "@refref/ui/components/auth/auth-form";
import { PasswordStrengthMeter } from "@refref/ui/components/auth/password-strength-meter";
import { Field, FieldError, FieldLabel } from "@refref/ui/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@refref/ui/components/ui/input-group";

function usePasswordValidator() {
  const { emailAndPassword, localization: { auth } } = useAuth();
  const { minPasswordLength: minLength, maxPasswordLength: maxLength } = emailAndPassword;
  return ({ value }: { value: string }) => validateStringLength(value, {
    minLength,
    maxLength,
    minLengthMessage: auth.tooShort.replace("{{min}}", String(minLength)),
    maxLengthMessage: auth.tooLong.replace("{{max}}", String(maxLength)),
    requiredMessage: auth.fieldRequired,
  });
}

type NewPasswordProps = {
  disabled: boolean;
  placeholder: string;
  compromised: boolean;
  onEdit: () => void;
};

function PasswordField({
  disabled,
  placeholder,
  kind,
  compromised = false,
  onEdit,
}: Partial<Pick<NewPasswordProps, "compromised" | "onEdit">> & {
  kind: "current" | "new" | "confirm";
  disabled: boolean;
  placeholder: string;
}) {
  const field = useFieldContext<string>();
  const { emailAndPassword, localization: { auth } } = useAuth();
  const [visible, setVisible] = useState(false);
  const toggleLabel = visible ? auth.hidePassword : auth.showPassword;
  const invalid = compromised || isAuthFormFieldInvalid(field.state.meta);

  return (
    <Field data-invalid={invalid}>
      <FieldLabel htmlFor={field.name}>
        {kind === "confirm" ? auth.confirmPassword : auth.password}
      </FieldLabel>
      <InputGroup>
        <InputGroupInput
          id={field.name}
          name={field.name}
          type={visible ? "text" : "password"}
          autoComplete={kind === "current" ? "current-password" : "new-password"}
          placeholder={placeholder}
          required
          minLength={emailAndPassword.minPasswordLength}
          maxLength={emailAndPassword.maxPasswordLength}
          disabled={disabled}
          aria-invalid={invalid}
          value={field.state.value}
          onBlur={field.handleBlur}
          onChange={(event) => {
            field.handleChange(event.target.value);
            onEdit?.();
          }}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={() => setVisible((value) => !value)}
          >
            {visible ? <EyeOff /> : <Eye />}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {compromised ? <FieldError>{auth.passwordCompromised}</FieldError> : <AuthFormFieldError />}
      {kind === "new" && <PasswordStrengthMeter password={field.state.value} />}
    </Field>
  );
}

export const CurrentPasswordField = withAuthFieldGroup<
  { password: string }, unknown, { disabled: boolean }
>({
  render: function CurrentPassword({ group, disabled }) {
    const { localization } = useAuth();
    const onChange = usePasswordValidator();
    return (
      <group.AppField name="password" validators={{ onChange }}>
        {() => (
          <PasswordField kind="current" disabled={disabled} placeholder={localization.auth.passwordPlaceholder} />
        )}
      </group.AppField>
    );
  },
});

export const NewPasswordFields = withAuthFieldGroup<
  { password: string; confirmPassword: string }, unknown, NewPasswordProps
>({
  render: function NewPassword({ group, disabled, placeholder, compromised, onEdit }) {
    const { emailAndPassword, localization: { auth } } = useAuth();
    const validate = usePasswordValidator();
    return (
      <>
        <group.AppField name="password" validators={{ onChange: validate }}>
          {() => (
            <PasswordField
              kind="new"
              disabled={disabled}
              placeholder={placeholder}
              compromised={compromised}
              onEdit={onEdit}
            />
          )}
        </group.AppField>
        {emailAndPassword.confirmPassword && (
          <group.AppField
            name="confirmPassword"
            validators={{
              onChangeListenTo: ["password"],
              onChange: ({ value }) => validate({ value }) ?? validateMatchingValue(
                value,
                group.getFieldValue("password"),
                auth.passwordsDoNotMatch,
              ),
            }}
          >
            {() => (
              <PasswordField kind="confirm" disabled={disabled} placeholder={auth.confirmPasswordPlaceholder} />
            )}
          </group.AppField>
        )}
      </>
    );
  },
});
