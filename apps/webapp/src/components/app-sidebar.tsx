import type { ComponentProps } from "react";
import {
  Link,
  useLocation,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import { SidebarBrand, SidebarNavItem } from "@refref/ui/components/app-shell";
import { Kbd, KbdGroup } from "@refref/ui/components/ui/kbd";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@refref/ui/components/ui/sidebar";
import { CircleHelp, CodeXml, Handshake, MessagesSquare, Search } from "lucide-react";
import { tr } from "../lib/partner-language";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@refref/ui/components/ui/dialog";
import { config } from "../lib/config";
import { projectHref, usePartnerPrograms, useUrlWorkspaceId } from "../lib/console";
import { modifierKey } from "../lib/modifier-key";
import {
  consoleNav,
  navItemOf,
  workspaceNav,
  type ConsoleNavItem,
} from "../lib/console-nav";
import { NavUser } from "./nav-user";

/**
 * The Console sidebar: the logo with the collapse button beside it, the
 * search of the Project, one unlabeled main group, the labeled groups, and
 * the footer with the avatar menu. Project pages show only inside a Project;
 * outside one, the Workspace pages show. Collapsed, it is a rail of icons
 * with their names as tooltips, and the collapse button sits below the logo.
 */
export function AppSidebar({ ...props }: ComponentProps<typeof Sidebar>) {
  const workspaceId = useUrlWorkspaceId();
  const admin = useIsWorkspaceAdmin();
  const { projectId } = useParams({ strict: false });
  const partnerPrograms = usePartnerPrograms(projectId);
  const pathname = useLocation({ select: (location) => location.pathname });
  const active = projectId ? navItemOf(pathname, projectId).item : undefined;

  // The Program filter stays when the user changes pages.
  const program = useSearch({
    strict: false,
    select: (search: { program?: unknown; source?: unknown }) =>
      search.source !== "partner" && typeof search.program === "string" ? search.program : undefined,
  });

  const renderItem = (item: ConsoleNavItem) => {
    if ((item.admin && !admin) || (item.path === "payouts" && !partnerPrograms)) return null;
    const page =
      projectId && item.path
        ? projectHref(workspaceId, projectId, item.path)
        : "/";
    const url = program
      ? `${page}?program=${encodeURIComponent(program)}`
      : page;
    return (
      <SidebarNavItem
        key={item.title}
        title={item.title}
        icon={item.icon}
        isActive={item === active}
        render={<Link to={url} />}
      />
    );
  };

  return (
    <Sidebar collapsible="icon" {...props}>
      <SidebarBrand
        home={
          <Link
            to={projectId ? projectHref(workspaceId, projectId, "home") : "/"}
          />
        }
      />
      <SidebarContent>
        {projectId && (
          // pt-0.5 keeps the outline and focus ring of the Search button
          // inside the scroll area of SidebarContent, which clips at its top.
          <SidebarGroup className="pt-0.5 pb-1">
            <SidebarMenu>
              <SidebarMenuItem>
                {/* GlobalSearch opens on a click of `data-search-trigger`. */}
                <SidebarMenuButton
                  data-search-trigger
                  tooltip={`Search (${modifierKey}K)`}
                  variant="outline"
                  className="text-muted-foreground"
                >
                  <Search />
                  <span>Search</span>
                  <KbdGroup className="ml-auto group-data-[collapsible=icon]:hidden">
                    <Kbd>{modifierKey}</Kbd>
                    <Kbd>K</Kbd>
                  </KbdGroup>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroup>
        )}
        {!projectId && (
          <SidebarGroup className="py-1">
            <SidebarGroupLabel className="h-7 text-[11px]">
              Workspace
            </SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu className="gap-px">
                {workspaceNav.map((item) => {
                  const url = `/${workspaceId}/${item.path ?? ""}`;
                  return (
                    <SidebarNavItem
                      key={item.title}
                      title={item.title}
                      icon={item.icon}
                      isActive={pathname.startsWith(url)}
                      render={<Link to={url} />}
                    />
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
        {projectId &&
          consoleNav.groups.map((group, index) => (
            <SidebarGroup key={group.label ?? index} className="py-1">
              {group.label && (
                <>
                  {/* Collapsed, a rule stands in for the group's label. */}
                  <div
                    aria-hidden
                    className="bg-sidebar-border mx-2 mb-1 hidden h-px group-data-[collapsible=icon]:block"
                  />
                  <SidebarGroupLabel className="h-7 text-[11px]">
                    {group.label}
                  </SidebarGroupLabel>
                </>
              )}
              <SidebarGroupContent>
                <SidebarMenu className="gap-px">
                  {group.items.map(renderItem)}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton tooltip={tr("Кабинет партнёра", "Partner portal")} render={<Link to="/participant-portal" />}>
              <Handshake /><span>{tr("Кабинет партнёра", "Partner portal")}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            {config.docsOrigin ? (
              <SidebarMenuButton tooltip="Help" render={
                <a href={`${config.docsOrigin}/docs/platform`} target="_blank" rel="noopener noreferrer" />
              }>
                <CircleHelp /><span>Help</span>
              </SidebarMenuButton>
            ) : (
              <Dialog>
                <DialogTrigger render={<SidebarMenuButton tooltip="Help" />}>
                  <CircleHelp /><span>Help</span>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Getting started</DialogTitle>
                    <DialogDescription>
                      Select a Project, open Programs to set rules, then test in Sandbox before using Live keys.
                      Keep API keys on your server. Ask your Workspace administrator for the local guide.
                    </DialogDescription>
                  </DialogHeader>
                </DialogContent>
              </Dialog>
            )}
          </SidebarMenuItem>
          {import.meta.env.VITE_REFREF_SOURCE_OFFER === "true" && (
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="Corresponding source" render={<a href="/source/" rel="noreferrer" />}>
                <CodeXml /><span>Corresponding source</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {config.communityURL && (
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="Community" render={
                <a href={config.communityURL} target="_blank" rel="noopener noreferrer" />
              }>
                <MessagesSquare /><span>Community</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
        </SidebarMenu>
        <NavUser />
      </SidebarFooter>
    </Sidebar>
  );
}
