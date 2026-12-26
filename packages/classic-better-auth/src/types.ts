import type { classicPurchaseSchema, classicSignupSchema } from "@refref/api-contracts/v1";
import { z } from "zod";

export interface RefRefPluginOptions {
  apiKey: string;
  /** Explicit direct API base or gateway base ending in /tracking. */
  apiUrl: string;
  productId: string;
  programId?: string;
  /** Defaults to refref-refcode. Use refref_refcode for the old manual cookie. */
  cookieName?: string;
  disableSignupTracking?: boolean;
  /** Replaces, rather than supplements, the built-in signup POST. */
  customSignupTrack?: (data: SignupTrackingData) => Promise<void>;
}

export type SignupTrackingPayload = z.input<typeof classicSignupSchema>;
export type PurchaseTrackingPayload = z.input<typeof classicPurchaseSchema>;
export type SignupTrackingData = Omit<SignupTrackingPayload, "payload"> &
  Pick<SignupTrackingPayload["payload"], "userId" | "email" | "name" | "refcode">;

// A legacy receipt can omit `success`, but explicitly false must not be
// stripped into an apparently successful event. Do not retain response PII.
export const trackingEventResponseSchema = z.object({
  success: z.literal(true).optional(),
  eventId: z.string().regex(/\S/),
  referralId: z.string().optional(),
  participantId: z.string().optional(),
}).transform(({ success: _, ...receipt }) => receipt);

export type TrackingEventData = z.infer<typeof trackingEventResponseSchema>;
export interface TrackingResponse {
  success: boolean;
  message?: string;
  data?: TrackingEventData;
}
