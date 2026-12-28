"use client";

// Local change: RefRef edits this Better Auth UI registry file. Each edit
// has a `Local change:` comment; keep them after a registry update.

import {
  type AdditionalField as AdditionalFieldConfig,
  type AdditionalFieldFormValue,
  DEFAULT_ADDITIONAL_FIELD_VALIDATION_DEBOUNCE_MS,
  getFormFieldErrors,
  normalizeAuthFormServerError,
  validateAdditionalFieldRequired,
  validateAdditionalFieldValue,
  validateEmailAddress,
  validateStringLength,
} from "@better-auth-ui/core";
import { useAuth } from "@better-auth-ui/react";
import {
  type AnyFormApi,
  createFormHook,
  createFormHookContexts,
} from "@tanstack/react-form";
import {
  type ComponentProps,
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useRef,
} from "react";

import { Button } from "@refref/ui/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@refref/ui/components/ui/field";
import { Input } from "@refref/ui/components/ui/input";
import { Spinner } from "@refref/ui/components/ui/spinner";
import { authErrorMessage } from "@refref/ui/lib/auth-ui";
import type { AdditionalFieldProps } from "@refref/ui/components/auth/additional-field";

// Local change: the field loads only for a form with additional fields. Its
// date, combobox, and slider inputs would add about 20 kB gzip to each form,
// and RefRef configures no additional fields.
const AdditionalField = lazy(() =>
  import("@refref/ui/components/auth/additional-field").then((module) => ({
    default: module.AdditionalField,
  })),
);

const { fieldContext, formContext, useFieldContext, useFormContext } =
  createFormHookContexts();

export { useFieldContext };

const DEFAULT_AUTH_FORM_SERVER_ERROR = "Unable to submit this form. Try again.";

export function focusFirstInvalidAuthFormControl(form: HTMLFormElement) {
  requestAnimationFrame(() => {
    form
      .querySelector<HTMLElement>(
        '[aria-invalid="true"]:not([disabled]), :invalid:not([disabled])',
      )
      ?.focus();
  });
}

export function AuthFormFieldError() {
  const field = useFieldContext<unknown>();
  if (!isAuthFormFieldInvalid(field.state.meta)) return null;

  const errors = getFormFieldErrors(field.state.meta.errors);

  return errors.length > 0 ? <FieldError errors={errors} /> : null;
}

function AuthFormServerError() {
  const form = useFormContext();

  return (
    <form.Subscribe selector={(state) => state.errorMap.onServer}>
      {(error) => {
        const formError =
          error && typeof error === "object" && "form" in error
            ? error.form
            : error;
        const errors = getFormFieldErrors(formError ? [formError] : []);
        return errors.length > 0 ? <FieldError errors={errors} /> : null;
      }}
    </form.Subscribe>
  );
}

export function setAuthFormServerError(
  form: AnyFormApi,
  error: unknown,
  fallbackMessage: string,
) {
  const normalized = normalizeAuthFormServerError(error, fallbackMessage);
  form.setErrorMap({
    onServer: {
      fields: normalized.fields ?? {},
      // Local change: the RefRef text of a known error code first.
      form: authErrorMessage(error) ?? normalized.form,
    },
  });
}

export function clearAuthFormServerError(form: AnyFormApi) {
  form.setErrorMap({ onServer: { fields: {} } });
}

export function clearAuthFormFieldServerError(
  form: AnyFormApi,
  fieldName: string,
) {
  form.setErrorMap({ onServer: undefined });
  if (!fieldName) return;

  const fieldMeta = form.getFieldMeta(fieldName as never);
  if (!fieldMeta?.errorMap.onServer) return;

  form.setFieldMeta(fieldName as never, (current = fieldMeta) => ({
    ...current,
    errorMap: { ...current.errorMap, onServer: undefined },
    errorSourceMap: { ...current.errorSourceMap, onServer: undefined },
  }));
}

export async function runAuthFormAction(
  form: AnyFormApi,
  action: () => Promise<unknown>,
  serverErrorMessage = DEFAULT_AUTH_FORM_SERVER_ERROR,
) {
  clearAuthFormServerError(form);
  try {
    await action();
    return true;
  } catch (error) {
    if (!form.state.errorMap.onServer) {
      setAuthFormServerError(form, error, serverErrorMessage);
    }
    return false;
  }
}

export async function submitAuthForm(
  form: AnyFormApi,
  serverErrorMessage = DEFAULT_AUTH_FORM_SERVER_ERROR,
) {
  const submitted = await runAuthFormAction(
    form,
    () => form.handleSubmit(),
    serverErrorMessage,
  );
  return submitted && form.state.isValid;
}

type AuthFormRootProps = Omit<ComponentProps<"form">, "onSubmit"> & {
  onBeforeSubmit?: () => void;
  serverErrorMessage?: string;
};

function AuthFormRoot({
  children,
  onBeforeSubmit,
  onInput,
  serverErrorMessage = DEFAULT_AUTH_FORM_SERVER_ERROR,
  ...props
}: AuthFormRootProps) {
  const form = useFormContext();
  const submittingRef = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submittingRef.current || form.state.isSubmitting) return;

    const formElement = event.currentTarget;
    onBeforeSubmit?.();
    submittingRef.current = true;
    try {
      const isValid = await submitAuthForm(form, serverErrorMessage);
      if (!isValid) focusFirstInvalidAuthFormControl(formElement);
    } finally {
      submittingRef.current = false;
    }
  }

  return (
    <form
      {...props}
      onInvalid={(event) =>
        focusFirstInvalidAuthFormControl(event.currentTarget)
      }
      onInput={(event) => {
        const target = event.target;
        const fieldName =
          target instanceof HTMLInputElement ||
          target instanceof HTMLSelectElement ||
          target instanceof HTMLTextAreaElement
            ? target.name
            : "";
        clearAuthFormFieldServerError(form, fieldName);
        onInput?.(event);
      }}
      onSubmit={submit}
    >
      {children}
    </form>
  );
}

type AuthFormTextFieldProps = Omit<
  ComponentProps<typeof Input>,
  "name" | "onBlur" | "onChange" | "value"
> & {
  description?: ReactNode;
  fallback?: ReactNode;
  label: ReactNode;
};

function AuthFormTextField({
  description,
  fallback,
  id,
  label,
  ...props
}: AuthFormTextFieldProps) {
  const field = useFieldContext<string>();
  const isInvalid = isAuthFormFieldInvalid(field.state.meta);
  const inputId = id ?? field.name;

  return (
    <Field data-invalid={isInvalid}>
      <FieldLabel htmlFor={inputId}>{label}</FieldLabel>
      {fallback ?? (
        <Input
          {...props}
          aria-busy={field.state.meta.isValidating || undefined}
          aria-invalid={isInvalid}
          id={inputId}
          name={field.name}
          onBlur={field.handleBlur}
          onChange={(event) => field.handleChange(event.target.value)}
          value={field.state.value}
        />
      )}
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      <AuthFormFieldError />
    </Field>
  );
}

function AuthFormSubmitButton({
  children,
  disabled,
  isPending,
  ...props
}: ComponentProps<typeof Button> & { isPending?: boolean }) {
  const form = useFormContext();

  return (
    <form.Subscribe
      selector={(state) => [state.isSubmitting, state.isValidating] as const}
    >
      {([isSubmitting, isValidating]) => (
        <Button
          {...props}
          aria-busy={isPending || isSubmitting || undefined}
          aria-disabled={
            disabled || isPending || isSubmitting || isValidating || undefined
          }
          disabled={disabled || isPending || isSubmitting || isValidating}
          type="submit"
        >
          {isPending || isSubmitting ? (
            <Spinner data-icon="inline-start" />
          ) : null}
          {children}
        </Button>
      )}
    </form.Subscribe>
  );
}

type AuthFormAdditionalFieldProps = Omit<
  AdditionalFieldProps,
  "errors" | "isInvalid" | "name" | "onBlur" | "onChange" | "value"
>;

function AuthFormAdditionalField(props: AuthFormAdditionalFieldProps) {
  const field = useFieldContext<AdditionalFieldFormValue>();
  const form = useFormContext();
  const isInvalid = isAuthFormFieldInvalid(field.state.meta);

  return (
    <Suspense fallback={null}>
      <AdditionalField
        {...props}
        errors={
          isInvalid ? getFormFieldErrors(field.state.meta.errors) : undefined
        }
        isInvalid={isInvalid}
        name={field.name}
        onBlur={field.handleBlur}
        onChange={(value) => {
          clearAuthFormFieldServerError(form, field.name);
          field.handleChange(value);
        }}
        value={field.state.value}
      />
    </Suspense>
  );
}

export const {
  useAppForm: useAuthForm,
  withFieldGroup: withAuthFieldGroup,
  withForm: withAuthForm,
} = createFormHook({
  fieldComponents: {
    AuthFormAdditionalField,
    AuthFormFieldError,
    AuthFormTextField,
  },
  fieldContext,
  formComponents: {
    AuthFormRoot,
    AuthFormServerError,
    AuthFormSubmitButton,
  },
  formContext,
});

// Local change: use the same TanStack field bindings for credentials, invitations
// and settings. The parent form owns defaults, resets and submission.
export const AuthEmailField = withAuthFieldGroup<
  { email: string },
  unknown,
  { disabled: boolean; fallback?: ReactNode; invitation?: boolean }
>({
  render: function EmailField({ group, disabled, fallback, invitation }) {
    const { localization: { auth } } = useAuth();
    return (
      <group.AppField
        name="email"
        validators={{
          onChange: ({ value }) =>
            validateEmailAddress(value, {
              invalidMessage: auth.invalidEmail,
              requiredMessage: auth.fieldRequired,
            }),
        }}
      >
        {(field) => (
          <field.AuthFormTextField
            id={invitation ? "invite-member-email" : undefined}
            label={auth.email}
            type="email"
            autoFocus={invitation}
            autoComplete={invitation ? undefined : "email"}
            placeholder={invitation ? auth.email : auth.emailPlaceholder}
            required={!invitation}
            disabled={disabled}
            fallback={fallback}
          />
        )}
      </group.AppField>
    );
  },
});

export const ProfileNameField = withAuthFieldGroup<
  { name: string },
  unknown,
  Pick<AuthFormTextFieldProps, "id" | "label" | "autoComplete" | "placeholder" | "disabled" | "fallback">
>({
  render: function NameField({ group, id, label, autoComplete, placeholder, disabled, fallback }) {
    const { localization } = useAuth();
    return (
      <group.AppField
        name="name"
        validators={{
          onChange: ({ value }) =>
            validateStringLength(value, {
              requiredMessage: localization.auth.fieldRequired,
              trim: true,
              maxLength: 100,
              maxLengthMessage: "Name must be at most 100 characters.",
            }),
        }}
      >
        {(field) => (
          <field.AuthFormTextField
            id={id}
            label={label}
            autoComplete={autoComplete}
            placeholder={placeholder}
            disabled={disabled}
            fallback={fallback}
          />
        )}
      </group.AppField>
    );
  },
});

export function isAuthFormFieldInvalid({
  isTouched,
  isValid,
}: {
  isTouched: boolean;
  isValid: boolean;
}) {
  return isTouched && !isValid;
}

export function getAuthAdditionalFieldValidators(
  field: AdditionalFieldConfig,
  requiredMessage: string,
) {
  return {
    onChange: ({ value }: { value: AdditionalFieldFormValue }) =>
      validateAdditionalFieldRequired(field, value, requiredMessage),
    onChangeAsync: field.validate
      ? ({ value }: { value: AdditionalFieldFormValue }) =>
          validateAdditionalFieldValue(field, value)
      : undefined,
    onChangeAsyncDebounceMs: field.validate
      ? (field.validateDebounceMs ??
        DEFAULT_ADDITIONAL_FIELD_VALIDATION_DEBOUNCE_MS)
      : undefined,
  };
}
