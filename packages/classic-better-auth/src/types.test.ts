import { classicSignupSchema } from "@refref/api-contracts/v1";
import { expect, it } from "vitest";
import { trackingEventResponseSchema } from "./types";
import { resolveReferralRequestSchema, referralCodeResolutionSchema } from "./index";

const signup = {
  timestamp: "2024-01-01T00:00:00Z",
  productId: "prod-123",
  payload: { userId: "user-789", refcode: "REF123", email: "test@example.com" },
};

it("accepts a classic signup with email and refcode without a program", () => {
  expect(classicSignupSchema.parse(signup)).toStrictEqual(signup);
});

it("rejects a signup missing productId or userId even with timestamp and email", () => {
  const { timestamp, productId, payload } = signup;
  const emailOnly = { email: payload.email };
  for (const invalid of [{ timestamp, payload: emailOnly }, { timestamp, payload }, { timestamp, productId, payload: emailOnly }]) {
    expect(classicSignupSchema.safeParse(invalid).success).toBe(false);
  }
});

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
