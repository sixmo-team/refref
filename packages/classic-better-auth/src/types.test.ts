import { expect, it } from "vitest";
import { trackingEventResponseSchema } from "./types";
import { resolveReferralRequestSchema, referralCodeResolutionSchema } from "./index";

it("does not strip an explicit V1 failure into an event receipt", () => {
  for (const ack of [{ success: false, eventId: "evt" }, { eventId: " " }, { success: true }]) {
    expect(trackingEventResponseSchema.safeParse(ack).success).toBe(false);
  }
  expect(trackingEventResponseSchema.parse({ eventId: "evt", email: "private@example.test" })).toEqual({ eventId: "evt" });
});

it("normalizes input codes, not a server's foreign or malformed resolution", () => {
  const request = { productId: "shop", programId: "campaign", customerExternalId: "buyer", code: "  Fresh  " };
  expect(resolveReferralRequestSchema.parse(request).code).toBe("fresh");
  const resolution = {
    productId: "shop", programId: "campaign", referrerParticipantId: "seller",
    codeId: "token", canonicalCode: "fresh", calculationVersion: 1,
    currency: "RUB", firstPaidOnly: false, buyerDiscount: { kind: "none" },
    commission: { basis: null, rules: [] },
  };
  expect(referralCodeResolutionSchema.parse(resolution)).toEqual(resolution);
  expect(referralCodeResolutionSchema.safeParse({ ...resolution, canonicalCode: "Fresh" }).success).toBe(false);
});
