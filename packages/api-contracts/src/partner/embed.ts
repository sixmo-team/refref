import { referralIdentifierSchema } from "@refref/types";
import { z } from "zod";
import { validText } from "./text";

export { legacyWidgetConfigSchema, type LegacyWidgetConfig } from "@refref/types";

const id = referralIdentifierSchema.refine(validText);
const claims = z.strictObject({
  productId: id,
  sub: id,
  email: z.email().max(320).optional(),
  name: z.string().max(200).refine(validText).optional(),
});
export type LegacyClaims = z.infer<typeof claims>;

// Do not strip native scope, audience or participant claims from a hybrid JWT.
export const legacyWidgetClaimsSchema = claims.extend({ iat: z.int(), exp: z.int() })
  .refine(({ iat, exp }) => exp > iat && exp - iat <= 3600);

export const legacyWidgetRequestSchema = z.strictObject({
  productId: id,
  refcode: z.string().min(1).max(64).optional(),
  // Old clients may send this local UI identifier. It is never a subject.
  participantId: z.string().optional(),
});
export type LegacyWidgetRequest = z.infer<typeof legacyWidgetRequestSchema>;
