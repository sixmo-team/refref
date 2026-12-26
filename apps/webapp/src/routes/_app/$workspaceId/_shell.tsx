import { createFileRoute, Outlet, useLocation } from "@tanstack/react-router";
import { ConsoleInvite } from "../../../components/console-invite";
import { AppShell } from "@refref/ui/components/app-shell";
import { AppSidebar } from "../../../components/app-sidebar";
import { ConsoleHeader } from "../../../components/console-header";

/** The Console pages with the app sidebar: the root, Projects, and each Project. */
export const Route = createFileRoute("/_app/$workspaceId/_shell")({
  component: function ConsoleLayout() {
    const { userId, workspaceId } = Route.useRouteContext();
    const search = useLocation({ select: location => location.searchStr });
    return (
      <AppShell sidebar={<AppSidebar variant="inset" />}>
        <ConsoleHeader />
        {/* The page stops at --page-max-width and stays centred. */}
        <div className="mx-auto flex w-full max-w-(--page-max-width) min-w-0 flex-1 flex-col">
          <ConsoleInvite userId={userId} workspaceId={workspaceId} search={search} />
          <Outlet />
        </div>
      </AppShell>
    );
  },
});
