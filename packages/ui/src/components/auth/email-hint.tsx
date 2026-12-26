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
