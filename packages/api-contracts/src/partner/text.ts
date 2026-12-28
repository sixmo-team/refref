import { referralIdentifierSchema } from "@refref/types";

// Neither PostgreSQL NUL nor an unpaired UTF-16 surrogate can round-trip
// through text and JSONB as the same value. Never rewrite a caller's ID.
export const validText = (value: string) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
export const operationId = referralIdentifierSchema.max(200).refine(validText);
