import { workspaceRoles } from "@refref/types";

export type WorkspaceRole = (typeof workspaceRoles)[number];

export function isWorkspaceManager(role: string | undefined): role is "owner" | "admin" {
  return role === "owner" || role === "admin";
}

// Only an owner can manage an ownership grant, including legacy composite roles.
export const adminInvitationRoles = ["admin", "member"] as const satisfies readonly WorkspaceRole[];

/** Better Auth also accepts comma-separated roles. A Workspace has exactly one. */
export function singleRole(value: unknown): WorkspaceRole | undefined {
  const role: unknown = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return workspaceRoles.find(known => known === role);
}

/** Applied to live rows inside the same Workspace lock as leaveWorkspace. */
export function mayEditMember(actor: string, current: string, next: string | null, self: boolean): boolean {
  if (!singleRole(current) || (next !== null && !singleRole(next)) || (self && next === null)) return false;
  return actor === "owner" || (actor === "admin" && current !== "owner" && next !== "owner");
}
