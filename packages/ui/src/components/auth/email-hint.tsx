import { useAuth } from "@better-auth-ui/react";
import type { AnyFormApi } from "@tanstack/react-form";
export const VERIFY_EMAIL_STORAGE_KEY = "better-auth-ui.verify-email";

/** Prefills are optional, including when access to sessionStorage itself is denied. */
export function storedEmail(key: string) {
  try {
    return window.sessionStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export function saveEmailHint(key: string, email?: string) {
  try {
    const storage = window.sessionStorage;
    // A failed write (e.g. quota) must not resurrect the previous address.
    storage.removeItem(key);
    if (email) storage.setItem(key, email);
  } catch {
    // The following page also works without a prefill.
  }
}

/** Request another link without submitting credentials or reusing an initial URL hint. */
export function VerificationLink({ form }: { form: AnyFormApi }) {
  const { basePaths, viewPaths, Link } = useAuth();
  return (
    <Link
      href={`${basePaths.auth}/${viewPaths.auth.verifyEmail}`}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey ||
          event.ctrlKey || event.shiftKey || event.altKey) return;
        const field = form.getFieldMeta("email");
        saveEmailHint(VERIFY_EMAIL_STORAGE_KEY,
          field?.isDirty && field.isValid ? form.getFieldValue("email").trim() : undefined);
      }}
      className="self-center text-sm underline-offset-4 hover:underline"
    >
      Request a verification link
    </Link>
  );
}
