import { z } from "zod";
import { type AppsV1Contract, id, text } from "../apps/v1/common";

// V1 uses signed major amounts, arbitrary currency text and exact event types.
// A custom type also needs a project-granted definition at write time.
export const classicRuleConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  trigger: z.strictObject({ event: text.regex(/\S/) }),
  participantType: z.enum(["referrer", "referee"]),
  conditions: z.strictObject({ firstPaidOnly: z.boolean() }).optional(),
  reward: z.strictObject({
    type: z.enum(["cash", "discount"]), amount: z.number(), unit: z.enum(["fixed", "percent"]).optional(),
    currency: text.optional(), minPurchaseAmount: z.number().optional(), validityDays: z.int().positive().optional(),
  }),
});
const priority = z.int().min(0).max(2_147_483_647);
const change = { programId: id, revision: z.int().positive() };
const byId = z.strictObject({ ...change, id });
const fields = z.strictObject({
  name: text.trim().min(1).max(100), description: text.optional(), type: text.regex(/\S/),
  config: classicRuleConfigSchema, priority, isActive: z.boolean(),
});
const ruleOrders = z.array(z.strictObject({ ruleId: id, priority })).min(1).refine(
  orders => new Set(orders.map(order => order.ruleId)).size === orders.length, "Duplicate rule ID",
);
const stamp = z.object({ ...change, version: z.int().positive() });
const response = stamp.extend({ id, isActive: z.boolean().nullable() });

export const classicRuleContracts = {
  "partner.ruleCreate": {
    request: fields.extend({ ...change, priority: priority.default(0), isActive: z.boolean().default(true) }), response,
  },
  "partner.ruleUpdate": { request: byId.extend(fields.partial().shape), response },
  "partner.ruleToggle": { request: byId, response },
  "partner.ruleRemove": { request: byId, response },
  "partner.ruleReorder": { request: z.strictObject({ ...change, ruleOrders }), response: stamp.extend({ ruleOrders }) },
} satisfies Record<string, AppsV1Contract>;
