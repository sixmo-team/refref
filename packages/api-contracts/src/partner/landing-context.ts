import { referralIdentifierSchema } from "@refref/types";
import { z } from "zod";
import { inputRefcodeSchema } from "./checkout";

export const landingContextRequestSchema = z.strictObject({ programId: referralIdentifierSchema.max(200), code: inputRefcodeSchema });
export const landingContextResponseSchema = z.strictObject({
  participantId: referralIdentifierSchema, displayName: z.string().optional(), email: z.string().email().optional(),
});
