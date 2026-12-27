import { describe, expect, it } from "vitest";
import { searchSettingsPages } from "./settings-pages";

describe("settings search", () => {
  it("matches settings pages by name or path, not by the IDs, and links them under the Workspace", () => {
    expect(searchSettingsPages("prj_acme", "ws_a", "prj_acme")).toEqual([]);
    expect(searchSettingsPages("secrets", "ws_a", "prj_acme")).toEqual([]);
    expect(searchSettingsPages("secrets", "ws_a", "prj_acme", true)).toEqual([
      {
        id: "project-secrets-settings",
        name: "Project Secrets",
        href: "/ws_a/prj_acme/settings/secrets",
      },
    ]);
    expect(searchSettingsPages("units", "ws_a", "prj_acme")).toEqual([
      {
        id: "project-custom-units-settings",
        name: "Custom units",
        href: "/ws_a/prj_acme/settings/custom-units",
      },
    ]);
    expect(searchSettingsPages("API", "ws_a", "prj_acme")).toEqual([]);
    expect(searchSettingsPages("API", "ws_a", "prj_acme", true)).toEqual([
      {
        id: "api-settings",
        name: "API",
        href: "/ws_a/settings/api-keys",
      },
    ]);
  });

  it("links legacy Product and Organization names and paths to the current scoped settings", () => {
    expect(searchSettingsPages("  ORGANIZATION MEMBERS ", "ws_a", "prj_acme")).toEqual([
      { id: "workspace-members-settings", name: "Workspace Members", href: "/ws_a/settings/members" },
    ]);
    expect(searchSettingsPages("Product", "ws_a", "prj_acme")).toEqual([
      { id: "project-settings", name: "Project", href: "/ws_a/prj_acme/settings/general" },
    ]);
    expect(searchSettingsPages("/settings/organization/general", "ws_a", "prj_acme")).toEqual([
      { id: "workspace-settings", name: "Workspace", href: "/ws_a/settings/general" },
    ]);
    for (const query of ["Product Secrets", "/settings/product/secrets"]) {
      expect(searchSettingsPages(query, "ws_a", "prj_acme")).toEqual([]);
      expect(searchSettingsPages(query, "ws_a", "prj_acme", true)).toEqual([
        { id: "project-secrets-settings", name: "Project Secrets", href: "/ws_a/prj_acme/settings/secrets" },
      ]);
    }
    const keys = "/settings/organization/api-keys";
    expect(searchSettingsPages(keys, "ws_a", "prj_acme")).toEqual([]);
    expect(searchSettingsPages(keys, "ws_a", "prj_acme", true)).toEqual([
      { id: "api-settings", name: "API", href: "/ws_a/settings/api-keys" },
    ]);
  });

  it("matches nothing for a blank query", () => {
    expect(searchSettingsPages("  ", "ws_a", "prj_acme")).toEqual([]);
  });
});
