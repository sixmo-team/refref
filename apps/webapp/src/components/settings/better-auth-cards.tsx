import { OrganizationInvitations } from "@refref/ui/components/auth/organization/organization-invitations";
import { OrganizationMembers } from "@refref/ui/components/auth/organization/organization-members";
import { OrganizationProfile } from "@refref/ui/components/auth/organization/organization-profile";
import { ChangeEmail } from "@refref/ui/components/auth/settings/account/change-email";
import { UserProfile } from "@refref/ui/components/auth/settings/account/user-profile";
import { AuthUI } from "../../lib/auth-ui";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { useRouteContext } from "@tanstack/react-router";
import { useConsoleQuery, useUrlWorkspaceId } from "../../lib/console";

/**
 * The Better Auth UI cards of the settings pages, with their provider. The
 * pages load this module when they render, so Better Auth UI is not in the
 * first load of any page (the bundle size budget).
 */

/**
 * The Workspace logo and name. Workspace deletion is disabled, so there is
 * no danger zone. The slug does not change after creation, so the profile
 * hides it. The card acts on the Workspace of
 * the URL.
 */
export function WorkspaceGeneralCards() {
  return (
    <AuthUI>
      <OrganizationProfile className="w-full" />
    </AuthUI>
  );
}

/**
 * The members and invitations of the Workspace of the URL, not of the
 * session's active one, so another tab cannot change which Workspace they
 * manage.
 */
export function WorkspaceMembersCards() {
  const admin = useIsWorkspaceAdmin();
  const workspaceId = useUrlWorkspaceId();
  const userId = useRouteContext({ from: "/_app", select: context => context.userId });
  const team = useConsoleQuery("workspace.team", { limit: 1 }, undefined, { expectedUserId: userId });
  if (team.isError) return <p role="alert">Team unavailable. Check your Workspace access.</p>;
  if (!team.data) return <p role="status">Loading team…</p>;
  const { counts, currentUserRole } = team.data;
  return (
    <AuthUI team key={`${workspaceId}:${userId}:${currentUserRole}`}>
      <div className="flex flex-col gap-6">
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {counts.total} members · {counts.owners} owners · {counts.admins} admins
        </p>
        <OrganizationMembers />
        {admin && currentUserRole !== "member" && <OrganizationInvitations />}
      </div>
    </AuthUI>
  );
}

/** The avatar, name, and email of the signed-in user. */
export function ProfileCards() {
  return (
    <AuthUI>
      <div className="flex flex-col gap-6">
        <UserProfile />
        <ChangeEmail />
      </div>
    </AuthUI>
  );
}
