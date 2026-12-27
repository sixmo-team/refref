import {
  useCallback,
  useMemo,
  type ComponentProps,
  type MouseEvent,
} from "react";
import { callbackPath, type AuthAppConfig } from "@refref/types";
import { AuthProvider } from "@refref/ui/components/auth/auth-provider";
import { authUIOptions } from "@refref/ui/lib/auth-ui";
import {
  createRootRouteWithContext,
  redirect,
  Link,
  Outlet,
  useRouter,
  useLocation,
} from "@tanstack/react-router";
import { Toaster } from "sonner";
import { Button } from "@refref/ui/components/ui/button";
import { PageCard } from "../components/auth-card";
import { authClient } from "../lib/auth-client";
import { authAppHref } from "../lib/redirect-to";

export interface RouterContext {
  /** The build-time configuration. */
  config: AuthAppConfig;
  emailHintFor: (pathname: string) => string | undefined;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  beforeLoad: ({ context, location, preload }) => {
    if (!context.config.signInMethods.password && /^\/reset-password\/?$/.test(location.pathname))
      redirect({
        href: authAppHref("/sign-in", location.searchStr, context.config, window.location.origin),
        replace: true,
        throw: true,
      });
    return { emailHint: preload ? undefined : context.emailHintFor(location.pathname) };
  },
  component: RootLayout,
  notFoundComponent: NotFound,
  errorComponent: LoadError,
});

/**
 * A password sign-up, and a sign-in with an email that is not verified, open
 * the check-email page. RefRef verifies by link.
 */
const viewPaths = { auth: { verifyEmail: "check-email" } };

/** Both form actions and links must replace the reset URL with its bearer token. */
function authNavigation(to: string, search: string, config: AuthAppConfig, replace?: boolean) {
  const { pathname, origin } = window.location;
  return {
    href: authAppHref(to, search, config, origin),
    replace: replace || /^\/reset-password\/?$/.test(pathname),
  };
}

function RootLayout() {
  const router = useRouter();
  const { config } = Route.useRouteContext();
  // The provider compares its props shallowly: stable values keep it from
  // resolving its configuration again at each navigation.
  const options = useMemo(
    () => authUIOptions(window.location.origin, config),
    [config],
  );
  // Each navigation goes through `authAppHref`, so a destination outside
  // the auth app returns through the callback page, which checks it.
  const navigate = useCallback(
    ({ to, replace }: { to: string; replace?: boolean }) =>
      void router.navigate(authNavigation(to, window.location.search, config, replace)),
    [router, config],
  );
  return (
    <AuthProvider
      authClient={authClient}
      {...options}
      viewPaths={viewPaths}
      // Without a `redirectTo` in the URL, a sign-in opens the callback
      // page, which opens the webapp root.
      redirectTo={callbackPath(undefined)}
      navigate={navigate}
      Link={AuthLink}
    >
      {/* index.html sets the dark class from the system theme. */}
      <Toaster theme="system" />
      <main className="bg-muted/30 flex min-h-screen w-full flex-col items-center justify-center p-4">
        <div className="flex w-full max-w-xl justify-center">
          <Outlet />
        </div>
        {import.meta.env.VITE_REFREF_SOURCE_OFFER === "true" && config.appURL.startsWith("https://") && (
          <a className="mt-4 text-sm underline" href={`${config.appURL}/source/`} rel="noreferrer">
            Corresponding source
          </a>
        )}
      </main>
    </AuthProvider>
  );
}

/**
 * A Better Auth UI link as a router navigation, with the return of the
 * current page (`authAppHref`).
 */
function AuthLink({
  href,
  to: _to,
  onClick,
  ...props
}: ComponentProps<"a"> & { href: string; to?: string }) {
  const router = useRouter();
  // The router location, so the link follows a change of the query.
  const { config } = Route.useRouteContext();
  const { searchStr } = useLocation();
  const target = authNavigation(href, searchStr, config);
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    void router.navigate(target);
  };
  return <a {...props} href={target.href} onClick={open} />;
}

/**
 * A page whose request to core failed, for example without a network. It
 * replaces the root layout, so it centers itself.
 */
function LoadError() {
  return (
    <main className="bg-muted/30 flex min-h-screen w-full items-center justify-center p-4">
      <PageCard
        title="Something went wrong"
        description="RefRef could not load this page. Check your connection and try again."
      >
        <Button onClick={() => window.location.reload()}>Try again</Button>
      </PageCard>
    </main>
  );
}

function NotFound() {
  return (
    <PageCard title="Page not found">
      <Link to="/sign-in" className="text-center text-sm underline">
        Go to sign-in
      </Link>
    </PageCard>
  );
}
