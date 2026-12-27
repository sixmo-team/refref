// Match legacy Product/Organization names and paths, but always navigate
// to the current Project or Workspace.
const settingsPages = [
  {
    id: "profile-settings",
    name: "Profile",
    path: "/settings/account/profile",
  },
  {
    id: "security-settings",
    name: "Security",
    path: "/settings/account/security",
  },
  {
    id: "appearance-settings",
    name: "Appearance",
    path: "/settings/account/appearance",
  },
  {
    id: "workspace-settings",
    name: "Workspace",
    aliases: ["organization", "/settings/organization/general"],
    path: "/settings/general",
    workspacePage: true,
  },
  {
    id: "workspace-members-settings",
    name: "Workspace Members",
    aliases: ["organization members", "/settings/organization/members"],
    path: "/settings/members",
    workspacePage: true,
  },
  {
    id: "project-settings",
    name: "Project",
    aliases: ["product", "/settings/product/general"],
    path: "/settings/general",
    projectPage: true,
  },
  {
    id: "project-secrets-settings",
    admin: true,
    name: "Project Secrets",
    aliases: ["product secrets", "/settings/product/secrets"],
    path: "/settings/secrets",
    projectPage: true,
  },
  {
    id: "project-custom-units-settings",
    name: "Custom units",
    path: "/settings/custom-units",
    projectPage: true,
  },
  {
    id: "api-settings",
    admin: true,
    name: "API",
    aliases: ["/settings/organization/api-keys"],
    path: "/settings/api-keys",
    workspacePage: true,
  },
];

/**
 * The settings pages that match a search query, with the href on the Project
 * of the page. A blank query matches nothing. The global search shows these
 * with the participants and Programs that the `partner.search` operation finds.
 */
export function searchSettingsPages(
  query: string,
  workspaceId: string,
  projectId: string,
  admin = false,
) {
  const match = query.trim().toLowerCase();
  if (!match) return [];
  return settingsPages
    .filter(
      (page) =>
        (!page.admin || admin) &&
        (page.name.toLowerCase().includes(match) ||
          page.path.includes(match) ||
          page.aliases?.some((alias) => alias.includes(match))),
    )
    .map((page) => ({
      id: page.id,
      name: page.name,
      href:
        "projectPage" in page
          ? `/${workspaceId}/${projectId}${page.path}`
          : "workspacePage" in page
            ? `/${workspaceId}${page.path}`
            : page.path,
    }));
}
