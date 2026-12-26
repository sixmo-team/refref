import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Outlet, useMatches } from "@tanstack/react-router";
import { Toaster } from "@refref/ui/components/toast";
import { NotFound } from "../components/not-found";

export interface RouterContext {
  queryClient: QueryClient;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: function Root() {
    return (
      <>
        <Toaster />
        <Outlet />
        {import.meta.env.VITE_REFREF_SOURCE_OFFER === "true" && <SourceFooter />}
      </>
    );
  },
  notFoundComponent: NotFound,
});

function SourceFooter() {
  const hasSidebar = useMatches({
    select: matches => matches.some(match => match.routeId === "/_app/$workspaceId/_shell"),
  });
  if (hasSidebar) return null;
  return (
    <footer className="p-4 text-center text-sm">
      <a className="underline" href="/source/" rel="noreferrer">Corresponding source</a>
    </footer>
  );
}
