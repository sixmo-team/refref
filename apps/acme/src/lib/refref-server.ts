import { setTimeout as delay } from "node:timers/promises";
import { SignJWT } from "jose";
import { referralIdentifierSchema as idSchema } from "@refref/types";
import {
  trackResponseSchema,
  v1ErrorSchema,
  type actorRefSchema,
  type PaidHistoryEvidenceIntake,
  type PurchaseEventIntake,
  type SignupEventIntake,
  type SubscriptionFactIntake,
} from "@refref/api-contracts/v1";
import { z } from "zod";
import {
  getRefRefConfig,
  type RefRefRuntimeConfig,
} from "./refref-runtime-config";
import { demoOrigin } from "./refref-config";
import type { User } from "./state";

const successSchema = z.object({ success: z.literal(true) });
const programSchema = successSchema.extend({
  programId: idSchema,
  participantId: idSchema,
});
const enrollmentSchema = programSchema.extend({ enrollmentId: idSchema });
const codeSchema = programSchema.extend({ refCodeId: idSchema });
const eventSchema = trackResponseSchema.extend({
  eventId: idSchema,
  participantId: idSchema,
});
const subscriptionSchema = successSchema.extend({
  subscriptionId: idSchema,
  subscriptionFactId: idSchema,
  participantId: idSchema,
});
const historySchema = successSchema.extend({ evidenceId: idSchema });
const revocationSchema = successSchema.extend({
  projectId: idSchema,
  id: idSchema,
  fulfillmentStatus: z.literal("revoked"),
  delivery: z.object({ status: z.literal("revoked") }),
  revocation: z.object({ id: idSchema }),
});

async function refrefRequest<S extends z.ZodType>(
  config: RefRefRuntimeConfig,
  path: string,
  contract: S,
  body?: unknown,
): Promise<z.output<S>> {
  const api = process.env.REFREF_API_URL;
  const origin = api === "http://api:3001" ? api : demoOrigin(api, 3001);
  const response = await fetch(`${origin}/v1${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "X-Api-Key": config.apiKey },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const error = v1ErrorSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    const code = error.success ? ` ${error.data.error.code}` : "";
    throw new Error(
      `RefRef operation ${path.split("?")[0]} failed (${response.status}${code}).`,
    );
  }
  return contract.parse(await response.json());
}

type Commencement = Extract<
  SubscriptionFactIntake,
  { kind: "subscription.started" }
>;

/**
 * Tells RefRef that ACME took back the storage of a voided Reward, so the
 * Reward shows as revoked.
 */
export async function revokeRefRefReward(rewardId: string) {
  const config = getRefRefConfig();
  const receipt = await refrefRequest(
    config,
    `/rewards/${encodeURIComponent(rewardId)}/revocation`,
    revocationSchema,
    { projectId: config.projectId },
  );
  if (receipt.id !== rewardId || receipt.projectId !== config.projectId)
    throw new Error("Unrelated revocation receipt.");
}

type SubscriptionRecord = {
  id: string;
  accepted: boolean;
  payload: Commencement;
};
type Signup = { programId: string; payload: SignupEventIntake };
type Payment = {
  payload: PurchaseEventIntake;
  history: PaidHistoryEvidenceIntake;
};
type Order = { userId: string; planId: string; payment?: Payment };
type IntegrationState = {
  signups: Map<string, Signup>;
  subscriptions: Map<string, SubscriptionRecord>;
  orders: Map<string, Order>;
  latest: Map<string, Payment>;
  jobs: Map<string, Promise<unknown>>;
};
const globalState = globalThis as typeof globalThis & {
  acmeIntegration?: IntegrationState;
};
const state = (globalState.acmeIntegration ??= {
  signups: new Map<string, Signup>(),
  subscriptions: new Map<string, SubscriptionRecord>(),
  orders: new Map<string, Order>(),
  latest: new Map<string, Payment>(),
  jobs: new Map<string, Promise<unknown>>(),
});
export function clearIntegrationState() {
  state.signups.clear();
  state.subscriptions.clear();
  state.orders.clear();
  state.latest.clear();
  state.jobs.clear();
}

/** ACME names each user as an individual participant, with the user ID as
 * its external ID. The user is also the actor of its own facts. */
const participantOf = (user: User): z.infer<typeof actorRefSchema> => ({
  kind: "individual",
  externalId: user.id,
});

export class RegistrationConflict extends Error {}
export class PaymentConflict extends Error {}

export function isRegisteredHere(user: User, config = getRefRefConfig()): boolean {
  return (
    user.refref?.projectId === config.projectId &&
    user.refref.programId === config.programId
  );
}

/** Freeze the identity moment before even the enrollment request can fail. */
async function registerSignup(user: User, handle: string | undefined, consent: boolean) {
  const config = getRefRefConfig();
  const { projectId, programId } = config;
  const participant = participantOf(user);
  let signup = state.signups.get(user.id);
  if (
    (user.refref && !isRegisteredHere(user, config)) ||
    (signup && (signup.payload.projectId !== projectId || signup.programId !== programId))
  )
    throw new RegistrationConflict("Registration belongs to another demo.");
  if (signup?.payload.identify && !consent)
    throw new RegistrationConflict("This signup already used a referral. To retry it, allow the same referral again.");
  if (!signup) {
    signup = {
      programId,
      payload: {
        type: "signup",
        projectId,
        sourceEventId: `signup:${user.id}`,
        participant,
        actor: participant,
        occurredAt: user.createdAt.toISOString(),
        ...(consent && handle && /^[A-Za-z0-9_-]{1,512}$/.test(handle) && { identify: { handle } }),
      },
    };
    state.signups.set(user.id, signup);
  }
  const input = { projectId, participant, programId };
  const enrollment = await refrefRequest(config, "/enrollments", enrollmentSchema, input);
  if (enrollment.programId !== programId)
    throw new Error("Unexpected enrollment program.");
  const code = await refrefRequest(config, "/referral-codes", codeSchema, input);
  if (code.programId !== programId || code.participantId !== enrollment.participantId)
    throw new Error("Unexpected referral code owner.");
  const { participantId } = await refrefRequest(
    config,
    "/track/events",
    eventSchema,
    signup.payload,
  );
  if (participantId !== enrollment.participantId)
    throw new Error("Unexpected signup participant.");
  user.refref = { projectId, programId, participantId };
}

export async function widgetToken(user: User) {
  const config = getRefRefConfig();
  if (!isRegisteredHere(user, config))
    throw new Error("This account has not completed RefRef registration.");
  const { kind, externalId } = participantOf(user);
  // The token names the Program that the Widget shows.
  const token = await new SignJWT({
    programId: config.programId,
    // Read the links, the referrals, and the Rewards.
    scope: "widget:read",
    participantKind: kind,
  })
    .setProtectedHeader({ alg: "HS256", typ: "refref-widget+jwt" })
    .setAudience("refref-widget")
    .setSubject(externalId)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(new TextEncoder().encode(config.clientSecret));
  return { token };
}

const plans = {
  basic: "999",
  pro: "2999",
  enterprise: "9999",
} as const;
export const paymentInputSchema = z.strictObject({
  planId: z.enum(["basic", "pro", "enterprise"]),
  requestId: z.string().uuid(),
});

/** Demo billing ledger: the server records a fully paid invoice; no payment provider is claimed. */
async function recordPayment(
  user: User,
  input: z.infer<typeof paymentInputSchema>,
) {
  const config = getRefRefConfig();
  const participant = participantOf(user);
  if (!isRegisteredHere(user, config))
    throw new RegistrationConflict("This account has not completed RefRef registration.");

  // Invoice IDs are project-wide. Reserve the owner and plan before sending
  // a subscription fact: its response can be lost, too.
  const requestId = input.requestId.toLowerCase(); // UUID hex is case-insensitive.
  const key = `${config.projectId}:${requestId}`;
  let order = state.orders.get(key);
  if (!order) {
    order = { userId: user.id, planId: input.planId };
    state.orders.set(key, order);
  } else if (order.userId !== user.id || order.planId !== input.planId) {
    throw new PaymentConflict("Payment operation already identifies another plan or user.");
  }
  if (!order.payment) {
    const subscriptionKey = `${config.projectId}:${user.id}:${input.planId}`;
    let subscription = state.subscriptions.get(subscriptionKey);
    if (!subscription) {
      const id = `acme-sub:${user.id}:${input.planId}`;
      subscription = {
        id,
        accepted: false,
        payload: {
          projectId: config.projectId,
          participant,
          actor: participant,
          externalSubscriptionId: id,
          kind: "subscription.started",
          commencementPhase: "active",
          occurredAt: new Date().toISOString(),
        },
      };
      state.subscriptions.set(subscriptionKey, subscription);
    }
    if (!subscription.accepted) {
      const fact = await refrefRequest(
        config,
        "/subscriptions/facts",
        subscriptionSchema,
        subscription.payload,
      );
      if (fact.participantId !== user.refref?.participantId)
        throw new Error("Unexpected subscription participant.");
      subscription.accepted = true;
    }
    const id = `acme-invoice:${requestId}`;
    const previous = state.latest.get(user.id)?.history.coverage;
    // Proofs include both endpoints. Two invoices in one millisecond would
    // contradict the first proof. Never move the clock into the future.
    if (previous && Date.now() === Date.parse(previous.through)) await delay(1);
    const paidAt = new Date().toISOString();
    if (previous && paidAt <= previous.through)
      throw new Error("Invoice time has not advanced.");
    const amount = plans[input.planId];
    const purchaseKeys = previous ? [...previous.purchaseKeys] : [];
    purchaseKeys.push({ resourceType: "invoice", externalResourceId: id });
    order.payment = {
      payload: {
        type: "purchase",
        projectId: config.projectId,
        participant,
        actor: participant,
        purchase: {
          resourceType: "invoice",
          externalResourceId: id,
          externalSubscriptionId: subscription.id,
          paidAt,
          currency: "USD",
          currencyExponent: 2,
          paidAmountMinor: amount,
          taxMinor: "0",
          commissionableAmountMinor: amount,
        },
      },
      history: {
        projectId: config.projectId,
        sourceEvidenceId: `history:${id}`,
        participant,
        coverage: {
          from: user.createdAt.toISOString(),
          through: paidAt,
          complete: true,
          purchaseKeys,
        },
        sourceSnapshot: {
          source: "ACME server demo ledger",
          invoiceIds: purchaseKeys.map((p) => p.externalResourceId),
        },
      },
    };
    state.latest.set(user.id, order.payment);
  }
  const payment = order.payment;
  const result = await refrefRequest(
    config,
    "/track/events",
    eventSchema,
    payment.payload,
  );
  if (result.participantId !== user.refref?.participantId)
    throw new Error("Unexpected purchase participant.");
  await refrefRequest(
    config,
    "/evidence/paid-history",
    historySchema,
    payment.history,
  );
  return {
    success: true,
    eventId: result.eventId,
    invoiceId: payment.payload.purchase.externalResourceId,
    externalSubscriptionId: payment.payload.purchase.externalSubscriptionId,
    amountMinor: payment.payload.purchase.paidAmountMinor,
    currency: "USD",
  };
}

async function withUserOperation<T>(
  userId: string,
  operation: () => Promise<T>,
) {
  const previous = state.jobs.get(userId) ?? Promise.resolve();
  const work = previous.catch(() => undefined).then(operation);
  state.jobs.set(userId, work);
  try {
    return await work;
  } finally {
    if (state.jobs.get(userId) === work) state.jobs.delete(userId);
  }
}

export const registerAcmeSignup = (user: User, handle?: string, consent = !!handle) =>
  withUserOperation(user.id, () => registerSignup(user, handle, consent));

export const recordDemoPayment = (
  user: User,
  input: z.infer<typeof paymentInputSchema>,
) => withUserOperation(user.id, () => recordPayment(user, input));
