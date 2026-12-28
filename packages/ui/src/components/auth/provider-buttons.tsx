"use client";

import { type AuthView, getProviderId } from "@better-auth-ui/core";
import { useAuth } from "@better-auth-ui/react";
import type { ReactNode } from "react";
import { FieldSeparator } from "@refref/ui/components/ui/field";

import { cn } from "@refref/ui/lib/utils";
import { ProviderButton } from "@refref/ui/components/auth/provider-button";

export type ProviderButtonsProps = {
  socialLayout?: SocialLayout;
  view?: AuthView;
};

export type SocialLayout = "auto" | "horizontal" | "vertical" | "grid";

// Local change: a magic link is a separate sign-in method even without passwords.
export function AuthMethods({
  children,
  view,
  socialLayout,
  socialPosition,
  hasMagicLink,
}: ProviderButtonsProps & {
  children: ReactNode;
  socialPosition: "top" | "bottom";
  hasMagicLink?: boolean;
}) {
  const { socialProviders, emailAndPassword, localization } = useAuth();
  const providers = !!socialProviders?.length && (
    <ProviderButtons socialLayout={socialLayout} view={view} />
  );
  const separator = providers && (emailAndPassword.enabled || hasMagicLink) && (
    <FieldSeparator
      className={cn(
        "*:data-[slot=field-separator-content]:bg-card text-xs flex items-center",
        socialPosition === "top" && view === "signIn" && "m-0",
      )}
    >
      {localization.auth.or}
    </FieldSeparator>
  );
  return (
    <div className="flex flex-col gap-6">
      {socialPosition === "top" && <>{providers}{separator}</>}
      {children}
      {socialPosition === "bottom" && <>{separator}{providers}</>}
    </div>
  );
}

/**
 * Render sign-in buttons for configured social providers. Each button owns its own sign-in mutation
 * and reads the shared sign-in pending state from React Query.
 *
 * @param socialLayout - Preferred layout for the provider buttons; `"auto"` chooses based on the number of providers.
 */
export function ProviderButtons({
  socialLayout = "auto",
  view = "signIn",
}: ProviderButtonsProps) {
  const { socialProviders } = useAuth();

  const resolvedSocialLayout = socialLayout === "auto"
    ? (socialProviders?.length ?? 0) >= 4 ? "horizontal" : "vertical"
    : socialLayout;

  return (
    <div
      className={cn(
        "gap-3",
        resolvedSocialLayout === "grid" && "grid grid-cols-2",
        resolvedSocialLayout === "vertical" && "flex flex-col",
        resolvedSocialLayout === "horizontal" && "flex flex-row flex-wrap",
      )}
    >
      {socialProviders?.map((provider) => (
        <ProviderButton
          key={getProviderId(provider)}
          provider={provider}
          view={view}
          display={
            resolvedSocialLayout === "vertical"
              ? "full"
              : resolvedSocialLayout === "grid"
                ? "name"
                : "icon"
          }
          className={cn(resolvedSocialLayout === "horizontal" && "flex-1")}
        />
      ))}
    </div>
  );
}
