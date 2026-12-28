"use client";

import type { OrganizationAuthClient, OrganizationLocalization } from "@better-auth-ui/core/plugins/organization";
import { useListOrganizationInvitations } from "@better-auth-ui/react/plugins/organization";
import type { Invitation } from "better-auth/client";
import { useEffect, useMemo, useState } from "react";

export type ListedInvitation = Omit<Invitation, "status"> & {
  status: Invitation["status"] | "expired";
  invitedBy?: string;
};

export function invitationStatusLabel(status: ListedInvitation["status"], localization: OrganizationLocalization) {
  return status === "expired" ? "Expired" : localization[status];
}

// Better Auth keeps expired invitations pending in storage but excludes them
// from the limit. Derive a view for the table, filters and dialog, not the cache.
export function useInvitationList(authClient: OrganizationAuthClient, enabled = true) {
  const { data, dataUpdatedAt, isPending } = useListOrganizationInvitations(authClient, enabled ? {} : { enabled: false });
  const [now, setNow] = useState(Date.now);
  const { invitations, next, pendingCount } = useMemo(() => {
    const asOf = Math.max(now, dataUpdatedAt);
    let next = Infinity;
    let pendingCount = 0;
    const invitations: ListedInvitation[] = [];
    for (const invitation of data ?? []) {
      if (invitation.status === "pending") {
        const expiry = invitation.expiresAt.getTime();
        if (expiry <= asOf) {
          invitations.push({ ...invitation, status: "expired" });
          continue;
        }
        pendingCount++;
        next = Math.min(next, expiry);
      }
      invitations.push(invitation);
    }
    return { invitations, next, pendingCount };
  }, [data, dataUpdatedAt, now]);

  // One wake-up at the next expiry; clamp delays to the browser's signed 32-bit limit.
  useEffect(() => {
    if (!enabled || !Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [enabled, next, now]);
  return { invitations, pendingCount, isPending };
}
