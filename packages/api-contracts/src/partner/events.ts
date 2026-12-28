import { z } from "zod";
import { type AppsV1Contract, id, jsonObject, text } from "../apps/v1/common";
import { validText } from "./text";

// Legacy metadata describes the input, never the trusted transport or outcome.
const metadata = z.strictObject({
  schemaVersion: z.literal(1),
  source: z.enum(["auto", "api"]).optional(),
  reason: text.optional(),
  orderAmount: z.number().optional(),
  orderId: text.refine(validText).optional(),
  productIds: z.array(text.refine(validText)).optional(),
  customData: jsonObject.optional(),
});
const status = z.enum(["pending", "processed", "failed"]);

export const classicEventContracts = {
  "partner.eventCreate": {
    request: z.strictObject({
      programId: id.optional(), eventType: text.regex(/\S/), participantId: id.optional(),
      referralId: id.optional(), metadata: metadata.optional(),
    }),
    response: z.object({ eventId: id }),
  },
  "partner.eventStatus": {
    request: z.strictObject({ id, status, reason: text.regex(/\S/) }),
    response: z.object({ id, status }),
  },
} satisfies Record<string, AppsV1Contract>;
