/** Better Auth also accepts comma-separated roles. A Workspace has exactly one. */
export function singleRole(value: unknown): "owner" | "admin" | "member" | undefined {
  const role: unknown = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return role === "owner" || role === "admin" || role === "member" ? role : undefined;
}

/** Applied to live rows inside the same Workspace lock as leaveWorkspace. */
export function mayEditMember(actor: string, current: string, next: string | null, self: boolean): boolean {
  if (!singleRole(current) || (next !== null && !singleRole(next)) || (self && next === null)) return false;
  return actor === "owner" || (actor === "admin" && current !== "owner" && next !== "owner");
}
