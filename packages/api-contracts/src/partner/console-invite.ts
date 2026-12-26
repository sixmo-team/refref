import { legacyWidgetConfigSchema, type LegacyWidgetConfig } from "@refref/types";
import { z } from "zod";
import { inputRefcodeSchema } from "./checkout";

export const consoleInviteContract = {
  request: z.strictObject({ refcode: inputRefcodeSchema.optional() }),
  response: legacyWidgetConfigSchema.extend({
    // The classic decoder narrows the ordered record with a one-way transform.
    // Validate the same flags in both directions for the Console's Zod encoder.
    enabledPlatforms: z.custom<LegacyWidgetConfig["enabledPlatforms"]>(
      flags => legacyWidgetConfigSchema.shape.enabledPlatforms.in.safeParse(flags).success,
    ),
  }).strict(),
};
