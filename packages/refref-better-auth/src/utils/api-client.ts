import { env } from "node:process";
import { setTimeout as wait } from "node:timers/promises";
import { isBuiltInEventType, referralIdentifierSchema, sdkApiBase } from "@refref/types";
import {
  eventIntakeMember,
  identifyMember,
  identifyResponseSchema,
  trackResponseSchema,
  v1ErrorSchema,
  type CommonEventIntake,
  type identifySchema,
  type PurchaseEventIntake,
  type SignupEventIntake,
} from "@refref/api-contracts/v1";
import type { z } from "zod";
/** A signup or purchase fact as the backend gives it; the client adds its `type`. */
export type SignupIntake = Omit<SignupEventIntake, "type">;
export type PurchaseIntake = Omit<PurchaseEventIntake, "type">;
/** A body of `POST /v1/identify` in one of its three forms. */
export type IdentifyInput = z.input<typeof identifySchema>;
/** One call of the plugin. Give it to `RefRefAPIClient.deliver` to send it again. */
export type RefRefDelivery =
  | { operation: "signup"; body: SignupIntake }
  | { operation: "identify"; body: IdentifyInput };

/**
 * A call that RefRef refused or did not answer. `status` is the HTTP status,
 * and `code` the code of the error body; both are undefined when no response
 * came (a network failure or a timeout).
 */
export class RefRefAPIError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RefRefAPIError";
  }
}

const attemptTimeoutMs = 3000;
const receiptSchema = trackResponseSchema.extend({
  eventId: referralIdentifierSchema,
  participantId: referralIdentifierSchema,
});
// The waits before the second and the third attempt.
const retryDelaysMs = [100, 400];
/** No response, a server error, or a rate limit: the same call can succeed later. */
const transient = (error: unknown) =>
  error instanceof RefRefAPIError &&
  (error.status === undefined || error.status === 429 || error.status >= 500);

/**
 * The backend client of the RefRef API. Every call is safe to send again, so
 * a call that gets no response, a server error, or a rate limit is tried up
 * to three times, each with a 3-second timeout.
 */
export class RefRefAPIClient {
  readonly #apiKey: string;
  readonly #apiUrl: string;
  constructor(apiKey: string, apiUrl: string) {
    if (!apiKey || !apiKey.trim()) throw new TypeError("RefRef API key is required");
    this.#apiKey = apiKey;
    this.#apiUrl = sdkApiBase(apiUrl, env.NODE_ENV === "development" || env.NODE_ENV === "test");
  }
  private async attempt<T>(path: string, body: string, schema: z.ZodType<T>) {
    let response: Response;
    try {
      response = await fetch(`${this.#apiUrl}${path}`, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "X-Api-Key": this.#apiKey,
        },
        body,
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });
    } catch {
      // Transport errors can echo headers (including the API key).
      throw new RefRefAPIError(`RefRef ${path} got no response`);
    }
    if (!response.ok) {
      const envelope = v1ErrorSchema.safeParse(
        await response.json().catch(() => undefined),
      ).data;
      throw new RefRefAPIError(
        `RefRef ${path} failed with status ${response.status}`,
        response.status,
        envelope?.error.code,
      );
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      // Headers can arrive before a timeout or disconnect. A complete but
      // malformed response, unlike a lost body, is not a transient failure.
      if (!(error instanceof SyntaxError))
        throw new RefRefAPIError(`RefRef ${path} got no complete response`);
    }
    const result = schema.safeParse(data);
    if (!result.success)
      throw new RefRefAPIError(`Invalid RefRef ${path} response`, response.status);
    return result.data;
  }
  private async post<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const json = JSON.stringify(body);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.attempt(path, json, schema);
      } catch (error) {
        const delay = retryDelaysMs[attempt];
        if (delay === undefined || !transient(error)) throw error;
        await wait(delay);
      }
    }
  }
  /** One route accepts every event type. */
  private async track(body: unknown) {
    return this.post(
      "/v1/track/events",
      eventIntakeMember(body).parse(body),
      receiptSchema,
    );
  }
  trackSignup(payload: SignupIntake) {
    return this.track({ ...payload, type: "signup" });
  }
  trackPurchase(payload: PurchaseIntake) {
    return this.track({ ...payload, type: "purchase" });
  }
  /** A tenant-defined custom_* fact, with its own stable sourceEventId. */
  async trackCustomEvent(input: CommonEventIntake) {
    if (isBuiltInEventType(input.type))
      throw new TypeError("Use trackSignup or trackPurchase for built-in events");
    return this.track(input);
  }
  /** `POST /v1/identify`. */
  async identify(body: IdentifyInput) {
    const request = identifyMember(body).parse(body);
    // The three operations share a route. A different receipt, or a reference
    // still waiting for its participant, must not release a pending signup.
    return this.post("/v1/identify", request, identifyResponseSchema.refine((receipt) => {
      if ("handle" in request && (!("handle" in receipt) ||
          receipt.handle !== request.handle ||
          !referralIdentifierSchema.safeParse(receipt.identificationId).success)) return false;
      if ("participant" in request && (!("participantId" in receipt) ||
          !referralIdentifierSchema.safeParse(receipt.participantId).success)) return false;
      return !("reference" in request) || ("reference" in receipt &&
        receipt.reference.key === request.reference.key &&
        ("handle" in request || receipt.reference.resolvedAt !== null));
    }));
  }
  /** Sends a call of the plugin again, for example one that `onError` kept. */
  deliver(delivery: RefRefDelivery) {
    return delivery.operation === "signup"
      ? this.trackSignup(delivery.body)
      : this.identify(delivery.body);
  }
}
