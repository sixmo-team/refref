import { maxApiKeyDays, maxApiKeyNameLength, partnerActions, projectEnvironments, referralInstantSchema } from "@refref/types";
import { z } from "zod";

/** One Console issuer and one expiration policy. No caller-supplied metadata. */
export const apiKeyIssueBase = z.strictObject({
  organizationId: z.string().min(1).max(128),
  configId: z.enum(projectEnvironments),
  name: z.string().trim().min(1).max(maxApiKeyNameLength),
  expiresIn: z.int().min(86_400).max(maxApiKeyDays * 86_400).optional(),
});

// Offer and adjustment privileges need a separate admission.
export const partnerKeyRequest = apiKeyIssueBase.extend({
  preset: z.literal("partner"),
  projectId: z.string().min(1).max(128),
  programId: z.string().min(1).max(200).optional(),
  actions: z.array(z.enum(partnerActions)).min(1).max(partnerActions.length),
});

/** F program projection: no review records, actor IDs or internal revision. */
export const legacyProgramSchema = z.strictObject({
  id: z.string(), productId: z.string(), programTemplateId: z.string(),
  name: z.string(), status: z.literal("active"),
  startDate: referralInstantSchema.nullable(), endDate: referralInstantSchema.nullable(),
  createdAt: referralInstantSchema, updatedAt: referralInstantSchema,
  config: z.object({
    schemaVersion: z.number().optional(), actions: z.array(z.unknown()).optional(),
    rewardConfig: z.unknown().optional(), brandConfig: z.unknown().optional(),
    notification: z.unknown().optional(), templateConfig: z.unknown().optional(),
    widgetConfig: z.unknown().optional(),
    selfService: z.object({ enabled: z.boolean().optional(), termsId: z.string().optional() }).optional(),
    serverTracking: z.object({ calculationVersion: z.number(), approvedAt: z.string(), ownershipVerified: z.boolean() }).optional(),
  }).nullable(),
});
export type LegacyProgram = z.infer<typeof legacyProgramSchema>;
