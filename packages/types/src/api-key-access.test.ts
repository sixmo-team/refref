import { expect, it } from "vitest";
import {
  apiKeyAccess, apiKeyPresetPermissions, apiKeyStatements, partnerGrantSchema,
  partnerKeyAccess, partnerKeyStatements, type PartnerGrant,
} from "./api-key-access";

const grant: PartnerGrant = {
  workspaceId: "ws-a", environment: "live", projectId: "project-a", programId: "program-a",
  actions: ["resolve", "purchase"],
};
const key = {
  id: "key-a", referenceId: "ws-a", configId: "live", ...partnerKeyStatements(grant, "admin-a"),
};

it("requires both the exact partner statements and matching server scope", () => {
  expect(partnerKeyAccess(key)).toEqual({ id: "key-a", issuedBy: "admin-a", grant });
  const native = apiKeyStatements(apiKeyPresetPermissions.full_access);
  expect(apiKeyAccess(key.permissions)).toBeUndefined();
  expect(apiKeyAccess({ ...native, partner: ["classic"] })).toBeUndefined();
  for (const change of [
    { configId: "sandbox" }, { referenceId: "ws-b" }, { metadata: null }, { permissions: native },
    { metadata: { partnerGrant: grant } }, { metadata: { issuedBy: "admin-a" } },
    { permissions: { ...key.permissions, partner: ["resolve", "adjust"] } },
    { permissions: { ...key.permissions, programs: ["read"] } },
    { permissions: { ...key.permissions, projects: ["*"] } },
    { permissions: { ...key.permissions, projects: ["project-b"] } },
    { permissions: { ...key.permissions, partner: ["resolve"] } },
    { permissions: { ...key.permissions, partner: ["resolve", "resolve"] } },
  ]) expect(partnerKeyAccess({ ...key, ...change })).toBeUndefined();
});

it("cannot mix project-wide classic and program privileges or issue a wildcard", () => {
  expect(partnerGrantSchema.safeParse({ ...grant, programId: null, actions: ["classic"] }).success).toBe(true);
  expect(partnerGrantSchema.safeParse({ ...grant, actions: ["landing:read"] }).success).toBe(true);
  for (const change of [
    { actions: [] }, { actions: ["classic", "resolve"] }, { actions: ["resolve", "resolve"] },
    { actions: ["landing:read", "resolve"] }, { actions: ["adjust", "settle"] },
    { actions: ["resolve", "reserve"] }, { actions: ["purchase", "offer:resolve"] },
    { actions: ["full_access"] }, { projectId: "*" }, { programId: "*" }, { programId: null },
  ]) expect(partnerGrantSchema.safeParse({ ...grant, ...change }).success).toBe(false);
});
