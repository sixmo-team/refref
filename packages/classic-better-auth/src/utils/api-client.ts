import { env } from "node:process";
import {
  classicPurchaseSchema,
  classicSignupSchema,
  matchesPurchaseAck,
  minorPurchaseRequestSchema,
  minorPurchaseResponseSchema,
  referralCodeResolutionSchema,
  resolveReferralRequestSchema,
  type FrozenPurchase,
  type PurchaseAck,
  type ReferralCodeResolution,
} from "@refref/api-contracts/v1";
import { sdkApiBase } from "@refref/types";
import type { z } from "zod";
import {
  trackingEventResponseSchema,
  type PurchaseTrackingPayload,
  type SignupTrackingPayload,
  type TrackingResponse,
} from "../types";
import { postJson, type ReferralApiResult } from "./transport";
export type { ReferralApiResult } from "./transport";

/** Server-only classic API. No Better Auth instance is needed for manual calls. */
export class RefRefAPIClient {
  readonly #apiKey: string;
  readonly #apiUrl: string;

  constructor(apiKey: string, apiUrl: string) {
    if (!apiKey?.trim()) throw new TypeError("RefRef API key is required");
    this.#apiKey = apiKey;
    this.#apiUrl = sdkApiBase(apiUrl, env.NODE_ENV === "development" || env.NODE_ENV === "test");
  }

  private async post<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<ReferralApiResult<T>> {
    const result = await postJson(this.#apiUrl + path, this.#apiKey, body, signal);
    if (!result.success) return result;
    const parsed = schema.safeParse(result.data);
    return parsed.success
      ? { success: true, data: parsed.data }
      : { success: false, message: "Invalid RefRef response" };
  }

  async trackSignup(input: SignupTrackingPayload): Promise<TrackingResponse> {
    const request = classicSignupSchema.safeParse(input);
    if (!request.success) return { success: false, message: "Invalid signup" };
    return this.post("/v1/track/signup", request.data, trackingEventResponseSchema);
  }

  trackPurchase(input: PurchaseTrackingPayload): Promise<TrackingResponse>;
  trackPurchase(input: FrozenPurchase): Promise<ReferralApiResult<PurchaseAck>>;
  async trackPurchase(
    input: PurchaseTrackingPayload | FrozenPurchase,
  ): Promise<TrackingResponse | ReferralApiResult<PurchaseAck>> {
    const path = "/v1/track/purchase";
    const payload = input?.payload;
    if (payload && typeof payload === "object" && "orderAmountMinor" in payload) {
      const request = minorPurchaseRequestSchema.safeParse(input);
      if (!request.success) return { success: false, message: "Invalid frozen purchase" };
      const result = await this.post(path, request.data, minorPurchaseResponseSchema);
      if (result.success && !matchesPurchaseAck(request.data, result.data))
        return { success: false, message: "Purchase confirmation differs from frozen terms" };
      return result;
    }
    const request = classicPurchaseSchema.safeParse(input);
    if (!request.success) return { success: false, message: "Invalid classic purchase" };
    return this.post(path, request.data, trackingEventResponseSchema);
  }

  async resolveReferral(
    input: z.input<typeof resolveReferralRequestSchema>,
    options?: { signal?: AbortSignal },
  ): Promise<ReferralApiResult<ReferralCodeResolution>> {
    const request = resolveReferralRequestSchema.safeParse(input);
    if (!request.success) return { success: false, message: "Invalid referral request" };
    const result = await this.post(
      "/v1/referrals/resolve",
      request.data,
      referralCodeResolutionSchema,
      options?.signal,
    );
    if (result.success && (
      result.data.productId !== request.data.productId ||
      result.data.programId !== request.data.programId ||
      result.data.canonicalCode !== request.data.code
    )) return { success: false, message: "Referral response scope differs" };
    return result;
  }
}
