"use client";

import { signOutOptions } from "@better-auth-ui/core";
import { useAuth } from "@better-auth-ui/react";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@refref/ui/components/ui/button";
import { Spinner } from "@refref/ui/components/ui/spinner";
import { cn } from "@refref/ui/lib/utils";

export type SignOutProps = {
  className?: string;
};

/**
 * Signs the current user out on mount and renders a centered spinner while the operation completes.
 *
 * @param className - Optional additional class names appended to the root element
 * @returns The spinner shown during sign-out
 */
export function SignOut({ className }: SignOutProps) {
  const { authClient, basePaths, navigate, viewPaths } = useAuth();

  // Local change: keep the SDK's session invalidation, but show failures only here.
  const options = signOutOptions(authClient);
  const { mutateAsync: signOut } = useMutation({
    ...options,
    meta: { ...options.meta, errorPresentation: "inline" },
  });
  const [failed, setFailed] = useState(false);
  const request = useRef<ReturnType<typeof signOut> | null>(null);

  // Strict Mode can detach the mutation observer before the request settles.
  // Subscribe to the same attempt again, without repeating the POST.
  useEffect(() => {
    if (failed) return;
    let active = true;
    request.current ??= signOut();
    void request.current.then(
      result => {
        if (!active) return;
        if (result?.success) navigate({ to: `${basePaths.auth}/${viewPaths.auth.signIn}`, replace: true });
        else setFailed(true);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => { active = false; };
  }, [basePaths.auth, failed, navigate, signOut, viewPaths.auth.signIn]);

  // Local change: sign-in would redirect a still-signed-in user straight back.
  if (failed)
    return (
      <>
        <p role="alert">Could not sign out. Check your connection and try again.</p>
        <Button onClick={() => { request.current = null; setFailed(false); }}>Try again</Button>
      </>
    );
  return <Spinner className={cn("mx-auto my-auto", className)} />;
}
