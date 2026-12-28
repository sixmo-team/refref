"use client";

import { authMutationKeys } from "@better-auth-ui/core";
import { useIsMutating } from "@tanstack/react-query";

/** Disable competing sign-in methods, including plugin mutations, but not unrelated auth work. */
export function useSignInPending() {
  const signingIn = useIsMutating({ mutationKey: authMutationKeys.signIn.all });
  const signingUp = useIsMutating({ mutationKey: authMutationKeys.signUp.all });
  return signingIn + signingUp > 0;
}
