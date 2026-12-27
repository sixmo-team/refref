import {
  useCallback,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Link, useRouteContext, useRouter } from "@tanstack/react-router";
import { QueryCache, QueryClient } from "@tanstack/react-query";
import type { Member, User } from "better-auth/client";
import { AuthProvider } from "@refref/ui/components/auth/auth-provider";
import {
  authUIOptions,
  organizationPluginOptions,
  REAUTHENTICATION_QUERY_PARAM,
} from "@refref/ui/lib/auth-ui";
import { organizationPlugin } from "@refref/ui/lib/auth/organization-plugin";
import { authClient, listWorkspaceInvitations } from "./auth-client";
import { config, signInURL } from "./config";
import { consoleClient, useUrlWorkspaceId } from "./console";
import { openAfterLeave, queryClient } from "./query-client";

/**
 * The shared provider options. The provider compares its props shallowly, so
 * they are built once: a new object at each render would make it resolve its
 * configuration again and reset the forms of the cards.
 */
const options = authUIOptions(config.authAppURL, config);

/**
 * The Better Auth UI provider of the Console. Only the settings pages that
 * render Better Auth UI cards (the profile, and the Workspace general and
 * members pages) use it, so only their chunks load Better Auth UI. The other
 * pages read the Better Auth client from `ConsoleAuthClientProvider` in the
 * signed-in layout.
 */
export function AuthUI({ children, team = false }: { children: ReactNode; team?: boolean }) {
  // The Team card remounts on a Workspace or role change. Don't reuse its
  // directory, permissions or invitations in the next scope.
  const [cache] = useState(() => team ? new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, gcTime: 0 }, mutations: { gcTime: 0 } },
    queryCache: new QueryCache({
      onError: (_error, query) => query.setState({ data: undefined, dataUpdatedAt: 0 }),
    }),
  }) : queryClient);
  const router = useRouter();
  // Workspace settings live under the Workspace's URL. The organization
  // plugin finds a Workspace by its slug, so the provider gets the slug of
  // the Workspace that the URL names by ID. The cards then act on that
  // Workspace, not on the session's active one, which another tab can
  // change.
  const workspaceId = useUrlWorkspaceId();
  const slug = useRouteContext({
    strict: false,
    select: (context) =>
      context.workspaces?.find((workspace) => workspace.id === workspaceId)
        ?.slug,
  });
  const client = useMemo(
    () => authUIClient(workspaceId, next => openAfterLeave(router, next)),
    [workspaceId, router],
  );
  const plugins = useMemo(
    () => slug ? [organizationPlugin({ ...organizationPluginOptions, slug })] : [],
    [slug],
  );
  const navigate = useCallback(
    ({ to, replace }: { to: string; replace?: boolean }) => {
      // "Sign in again" of an action that needs a fresh session signs out
      // and opens `/sign-in` with a return to this
      // page. That page is on the auth app, which returns to an absolute URL.
      const { pathname } = new URL(to, window.location.origin);
      // After a leave, Better Auth UI opens its organizations settings view,
      // which the Console does not have: `authUIClient` has already opened
      // the Workspace that core moved the session to.
      if (pathname === "/settings/organizations") return;
      if (pathname === "/sign-in") {
        window.location.assign(
          `${signInURL(window.location.href)}&${REAUTHENTICATION_QUERY_PARAM}=true`,
        );
        return;
      }
      void router.navigate({ href: to, replace });
    },
    [router],
  );
  if (workspaceId && !slug) return <p role="alert">Workspace no longer available.</p>;
  return (
    <AuthProvider
      key={workspaceId}
      authClient={client}
      {...options}
      queryClient={cache}
      plugins={plugins}
      navigate={navigate}
      Link={AuthUILink}
    >
      {children}
    </AuthProvider>
  );
}

/**
 * The Better Auth client with `organization.leave` through core's
 * `workspace.leave`. Better Auth's own route is off: it runs no member
 * cleanup. The "Leave Workspace" item of the user's own row on the members
 * card, with its confirmation, calls it (`LeaveWorkspaceCard` is the other
 * way). Then `open` opens the Workspace that the session moved to. Better
 * Auth UI calls it with `throw: true`, so it returns the data and throws on
 * an error.
 */
function authUIClient(expectedId: string, open: (workspaceId: string | null) => void) {
  async function refreshTeam(id: string) {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["console", id, "workspace.team"] }),
      queryClient.invalidateQueries({ queryKey: ["workspace-role", id] }),
    ]);
  }
  function scope(organizationId: string) {
    if (!expectedId || expectedId !== organizationId) throw new Error("Workspace changed");
    return expectedId;
  }
  const listMembers = async (input: NonNullable<Parameters<typeof authClient.organization.listMembers>[0]>) => {
    const { query, fetchOptions } = input;
    const organizationId = scope(query?.organizationId ?? "");
    // A slug overrides the ID in Better Auth. Never let it change this scope.
    if (query?.organizationSlug) throw new Error("Workspace changed");
    // Keep explicit pages (including the one-row owner check), filters and
    // sorting on Better Auth. Only the searchable table needs every page.
    if (query?.limit !== undefined || query?.offset !== undefined || query?.filterField || query?.sortBy)
      return authClient.organization.listMembers(input);

    // A unique order keeps offset pages stable. Don't present an incomplete
    // directory if membership changes during the read.
    const limit = 100;
    const seen = new Set<string>();
    let data: { members: (Member & { user: Partial<User> })[]; total: number } | null = null;
    do {
      fetchOptions?.signal?.throwIfAborted();
      const result = await authClient.organization.listMembers({
        query: { organizationId, limit, offset: seen.size, sortBy: "id", sortDirection: "asc" },
        fetchOptions: { ...fetchOptions, throw: false },
      });
      if (result.error) {
        if (fetchOptions?.throw) throw result.error;
        return result;
      }
      const page = result.data;
      if ((data && page.total !== data.total) ||
          page.members.length !== Math.min(limit, page.total - seen.size))
        throw new Error("Team changed. Refresh and try again.");
      for (const row of page.members) {
        if (row.organizationId !== organizationId || seen.has(row.id))
          throw new Error("Team changed. Refresh and try again.");
        seen.add(row.id);
      }
      if (data) data.members.push(...page.members);
      else data = page;
    } while (seen.size < data.total);
    return fetchOptions?.throw ? data : { data, error: null };
  };
  const removeMember = async ({ organizationId, memberIdOrEmail }: { organizationId: string; memberIdOrEmail: string }) =>
    consoleClient(scope(organizationId), "workspace.removeMember", { memberId: memberIdOrEmail })
      .then(async result => { await refreshTeam(organizationId); return result; });
  const updateMemberRole = async (input: { organizationId: string; memberId: string; role: string | string[] }) => {
    const role = Array.isArray(input.role) && input.role.length === 1 ? input.role[0] : input.role;
    if (role !== "member" && role !== "admin" && role !== "owner") throw new Error("Choose one Workspace role");
    const updated = await consoleClient(scope(input.organizationId), "workspace.updateRole", { memberId: input.memberId, role });
    await refreshTeam(input.organizationId);
    return updated;
  };
  const leave = async ({ organizationId }: { organizationId: string }) => {
    const { workspaceId } = await consoleClient(
      scope(organizationId),
      "workspace.leave",
      {},
    );
    open(workspaceId);
    return { workspaceId };
  };
  const organization = new Proxy(authClient.organization, {
    get(target, key, receiver) {
      if (key === "leave") return leave;
      if (key === "listMembers") return listMembers;
      if (key === "listInvitations") return (input: {
        query: { organizationId: string }; fetchOptions?: { signal?: AbortSignal; throw?: boolean };
      }) => listWorkspaceInvitations(scope(input.query.organizationId), input);
      if (key === "removeMember") return removeMember;
      if (key === "updateMemberRole") return updateMemberRole;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  return new Proxy(authClient, {
    get: (target, key, receiver) =>
      key === "organization"
        ? organization
        : (Reflect.get(target, key, receiver) as unknown),
  });
}

/** A Better Auth UI link as a router link. */
function AuthUILink({
  href,
  to: _to,
  ...props
}: Omit<ComponentProps<"a">, "href"> & { href: string; to?: string }) {
  return <Link to={href} {...props} />;
}
