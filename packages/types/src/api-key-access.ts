import { z } from "zod";
import {
  apiKeyResources,
  projectEnvironments,
  type ApiKeyPreset,
  type ApiKeyResource,
} from "./referral-values";

/** The actions of each key resource. */
export const apiKeyActions = {
  intake: ["write"],
  participants: ["read", "write"],
  programs: ["read", "write"],
  referrals: ["read", "write", "void"],
  rewards: ["read", "fulfill", "void"],
  webhooks: ["read", "write"],
} as const satisfies Record<ApiKeyResource, readonly string[]>;

export type ApiKeyAction<R extends ApiKeyResource = ApiKeyResource> =
  (typeof apiKeyActions)[R][number];

/** The permission statements of a key: resource to allowed actions. */
export type ApiKeyPermissions = Partial<{
  [R in ApiKeyResource]: ApiKeyAction<R>[];
}>;

/**
 * The key field that names the Projects of a key, inside its Better Auth
 * `permissions` (server-only, so a browser cannot set it). `["*"]` is every
 * Project of the key's environment, also later ones.
 */
export const apiKeyProjectsField = "projects";
export const allProjects = "*";

const readAll: ApiKeyPermissions = {
  participants: ["read"],
  programs: ["read"],
  referrals: ["read"],
  rewards: ["read"],
  webhooks: ["read"],
};

/** The permissions of each preset except `custom`. */
export const apiKeyPresetPermissions: Record<
  Exclude<ApiKeyPreset, "custom">,
  ApiKeyPermissions
> = {
  integration: {
    intake: ["write"],
    participants: ["read", "write"],
    programs: ["read"],
    rewards: ["read", "fulfill"],
    webhooks: ["read", "write"],
  },
  read_only: readAll,
  full_access: Object.fromEntries(
    Object.entries(apiKeyActions).map(([resource, actions]) => [
      resource,
      [...actions],
    ]),
  ),
};

/** Whether `permissions` allow `action` on `resource`. */
export function apiKeyAllows(
  permissions: ApiKeyPermissions,
  resource: ApiKeyResource,
  action: string,
): boolean {
  return (
    (permissions[resource] as readonly string[] | undefined)?.includes(
      action,
    ) ?? false
  );
}

/** Only the known actions of the known resources; empty resources go. */
export function knownApiKeyPermissions(
  record: Partial<Record<string, readonly string[]>>,
): ApiKeyPermissions {
  const permissions: ApiKeyPermissions = {};
  for (const resource of apiKeyResources) {
    const allowed = apiKeyActions[resource] as readonly string[];
    const actions = record[resource]?.filter((action) =>
      allowed.includes(action),
    );
    if (actions && actions.length > 0)
      Object.assign(permissions, { [resource]: actions });
  }
  return permissions;
}

const storedPermissions = z.record(z.string(), z.array(z.string()));

export const partnerActions = [
  "classic", "resolve", "purchase", "offer:resolve", "reserve", "bind", "settle", "release", "adjust", "landing:read",
] as const;
export type PartnerAction = (typeof partnerActions)[number];
const exactId = z.string().min(1).max(200).refine(id => id.trim() !== "" && id !== allProjects);
export const partnerGrantSchema = z.strictObject({
  workspaceId: exactId,
  environment: z.enum(projectEnvironments),
  projectId: exactId,
  programId: exactId.nullable(),
  actions: z.array(z.enum(partnerActions)).min(1).max(partnerActions.length),
}).refine(({ actions, programId }) =>
  new Set(actions).size === actions.length &&
  (!actions.some(a => a === "resolve" || a === "purchase") || actions.every(a => a === "resolve" || a === "purchase")) &&
  (!(actions.includes("landing:read") || actions.includes("adjust")) || actions.length === 1) &&
  (actions.includes("classic") ? actions.length === 1 && programId === null : programId !== null),
);
export type PartnerGrant = z.infer<typeof partnerGrantSchema>;

/** The issuer and scope are server-only. Neither is a Better Auth client field. */
export function partnerKeyStatements(grant: PartnerGrant, issuedBy: string) {
  return {
    permissions: { [apiKeyProjectsField]: [grant.projectId], partner: grant.actions },
    metadata: { partnerGrant: grant, issuedBy },
  };
}

const partnerMetadata = z.strictObject({ partnerGrant: partnerGrantSchema, issuedBy: exactId });
const partnerPermissions = z.strictObject({
  [apiKeyProjectsField]: z.tuple([exactId]),
  partner: z.array(z.enum(partnerActions)).min(1).max(partnerActions.length),
});

export interface PartnerKey {
  id: string;
  issuedBy: string;
  grant: PartnerGrant;
}

/** Only after Better Auth verifies the key. A mixed or inconsistent record
 * does not fall back to either a project-wide grant or native permissions. */
export function partnerKeyAccess(key: {
  id: string; configId: string; referenceId: string; permissions?: unknown; metadata?: unknown;
}): PartnerKey | undefined {
  const meta = partnerMetadata.safeParse(key.metadata);
  const permissions = partnerPermissions.safeParse(key.permissions);
  if (!meta.success || !permissions.success || !key.id) return;
  const { partnerGrant: grant, issuedBy } = meta.data;
  const { projects, partner } = permissions.data;
  if (key.configId !== grant.environment || key.referenceId !== grant.workspaceId ||
      projects[0] !== grant.projectId || partner.length !== grant.actions.length ||
      !grant.actions.every(action => partner.includes(action))) return;
  return { id: key.id, issuedBy, grant };
}

export const maxApiKeyNameLength = 64;
/** Better Auth uses days, the HTTP contract uses seconds. */
export const maxApiKeyDays = 730;

/** Management projection only. Never accept a raw Better Auth key or metadata. */
export const apiKeyInventory = z.strictObject({
  items: z.array(z.strictObject({
    id: z.string(),
    configId: z.enum(projectEnvironments),
    name: z.string().nullable(),
    start: z.string().nullable(),
    permissions: storedPermissions.nullable(),
    partnerGrant: partnerGrantSchema.optional(),
    createdAt: z.coerce.date(),
    expiresAt: z.coerce.date().nullable(),
    lastRequest: z.coerce.date().nullable(),
  })).max(100),
  nextCursor: z.string().min(1).optional(),
});

/**
 * The access of a scoped key from its Better Auth `permissions`: the
 * Projects it reaches (absent is every Project of its environment)
 * and its resource permissions. A key without permissions, or without its
 * Project field, has no access.
 */
export function apiKeyAccess(
  stored: unknown,
):
  | { projectIds?: readonly string[]; permissions: ApiKeyPermissions }
  | undefined {
  const parsed = storedPermissions.safeParse(stored ?? undefined);
  if (!parsed.success || "partner" in parsed.data) return undefined;
  const { [apiKeyProjectsField]: projects, ...rest } = parsed.data;
  if (!projects || projects.length === 0) return undefined;
  const permissions = knownApiKeyPermissions(rest);
  return projects.includes(allProjects)
    ? { permissions }
    : { projectIds: projects, permissions };
}

/** The Better Auth `permissions` of a scoped key. */
export function apiKeyStatements(
  permissions: ApiKeyPermissions,
  projectIds?: readonly string[],
): Record<string, string[]> {
  return {
    ...Object.fromEntries(
      Object.entries(permissions).map(([resource, actions]) => [
        resource,
        [...actions],
      ]),
    ),
    [apiKeyProjectsField]: projectIds ? [...projectIds] : [allProjects],
  };
}
