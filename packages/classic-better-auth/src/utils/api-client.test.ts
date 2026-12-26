import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { expect, it, onTestFinished } from "vitest";
import { RefRefAPIClient, type MinorPurchaseRequest, type MinorPurchaseResponse } from "../index";

async function receiver(reply: RequestListener) {
  const server = createServer((request, response) => {
    request.resume();
    reply(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  return new RefRefAPIClient("test-key", `http://127.0.0.1:${address.port}/tracking/`);
}

const timestamp = "2026-10-19T00:00:00Z";
const scope = { productId: "shop", programId: "campaign" };
const signup = { timestamp, ...scope, payload: { userId: "buyer" } };
const resolve = { ...scope, code: "  Fresh  ", customerExternalId: "buyer" };
const resolution = {
  ...scope, canonicalCode: "fresh", codeId: "code", referrerParticipantId: "referrer",
  currency: "RUB", calculationVersion: 1, firstPaidOnly: false,
  buyerDiscount: { kind: "none" }, commission: { basis: null, rules: [] },
};

it.each(["", "file:///tracking", "https://user@site.test", "https://site.test/?a", "https://site.test/#", "http://api.example.net"])("does not send credentials to %s", (apiUrl) => {
  expect(() => new RefRefAPIClient("key", apiUrl)).toThrow();
});

it("never downgrades a malformed frozen order or mixed signup to a classic POST", async () => {
  let requests = 0;
  const client = await receiver((_, res) => {
    requests++;
    res.end('{"eventId":"wrong"}');
  });
  const invalid = { ...signup, payload: { userId: "" } };
  expect((await client.trackSignup(invalid)).success).toBe(false);
  for (const extra of [{ orderAmountMinor: 5 }, { referralSnapshot: {} }, { customer: {} }]) {
    const payload = { ...signup.payload, orderId: "order", orderAmount: 0.05, ...extra };
    const mixed = { ...signup, payload };
    // These are unchecked inputs from a JavaScript consumer.
    // @ts-expect-error a classic order may not carry frozen fields
    expect((await client.trackPurchase(mixed)).success).toBe(false);
    // @ts-expect-error a signup may not carry frozen fields
    expect((await client.trackSignup(mixed)).success).toBe(false);
  }
  expect(requests).toBe(0);
});

it("retains only an actual event receipt, not a 2xx failure or data from an error body", async () => {
  let body: unknown = { eventId: "evt", email: "private@example.test" };
  let status = 200;
  let requests = 0;
  const client = await receiver((_, res) => {
    requests++;
    res.writeHead(status).end(JSON.stringify(body));
  });
  expect(await client.trackSignup(signup)).toEqual({ success: true, data: { eventId: "evt" } });
  body = { success: false, eventId: "evt" };
  expect((await client.trackSignup(signup)).success).toBe(false);
  body = { success: true, eventId: "" };
  expect((await client.trackSignup(signup)).success).toBe(false);
  status = 503;
  body = { code: "UNAVAILABLE", message: "private@example.test" };
  const failure = await client.trackSignup(signup);
  expect(failure).toMatchObject({ success: false, statusCode: 503, code: "UNAVAILABLE" });
  expect(JSON.stringify(failure)).not.toContain("private@example.test");
  expect(requests).toBe(4);
});

it.each([true, false])("caps valid JSON at 256 KiB (chunked=%s)", async (chunked) => {
  const limit = 256 * 1024;
  let extra = 0;
  const client = await receiver((_, res) => {
    const head = '{"eventId":"evt","name":"';
    const tail = '"}';
    const bytes = limit + extra++;
    if (!chunked) res.setHeader("content-length", bytes);
    res.write(head);
    res.end("x".repeat(bytes - head.length - tail.length) + tail);
  });
  expect((await client.trackSignup(signup)).success).toBe(true);
  expect((await client.trackSignup(signup)).success).toBe(false);
});

it("checks the normalized code and both scope IDs on resolve", async () => {
  let changes: Partial<typeof resolution> = {};
  const client = await receiver((_, res) => {
    res.end(JSON.stringify({ ...resolution, ...changes }));
  });
  expect(await client.resolveReferral(resolve)).toEqual({ success: true, data: resolution });
  for (changes of [{ productId: "other" }, { programId: "other" }, { canonicalCode: "other" }]) {
    expect((await client.resolveReferral(resolve)).success).toBe(false);
  }
});

it("aborts a live resolve once, without retrying it", async () => {
  const controller = new AbortController();
  const paths: string[] = [];
  const client = await receiver((req, res) => {
    paths.push(req.url!);
    res.writeHead(200).write("{");
    controller.abort();
  });
  expect((await client.resolveReferral(resolve, { signal: controller.signal })).success).toBe(false);
  expect(paths).toEqual(["/tracking/v1/referrals/resolve"]);
});

it("matches frozen amounts, basis, rule configs, recipients and unique IDs, including zero commission", async () => {
  const config = {
    schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer",
    reward: { type: "cash", unit: "percent", amount: 50, currency: "RUB" },
  } as const;
  const order: MinorPurchaseRequest = {
    ...scope, timestamp,
    payload: {
      userId: "buyer", orderId: "order", orderAmountMinor: 100, currency: "RUB",
      customer: { name: "Buyer", email: "buyer@example.test" },
      referralSnapshot: {
        schemaVersion: 1, calculationVersion: 1, acceptedAt: timestamp, offerVersion: "a".repeat(64),
        firstPaidOnly: false,
        attribution: { ...scope, codeValue: "fresh", codeId: "code", referrerParticipantId: "referrer" },
        pricing: {
          planCode: "plan", priceVersion: "rev", currency: "RUB", baseAmountMinor: 101,
          discountAmountMinor: 1, payableAmountMinor: 100, buyerDiscountApplicable: true, buyerDiscountReason: null,
        },
        buyerDiscount: { kind: "fixed", amountMinor: 1, minPurchaseAmountMinor: null },
        commission: { basis: "base_amount", rules: [{ ruleId: "half", priority: 1, config }] },
      },
    },
  };
  const reward = {
    id: "reward", ruleId: "half", participantId: "referrer", type: "cash", amountMinor: 51, currency: "RUB", config,
  } as const;
  const ack: MinorPurchaseResponse = {
    ...scope, success: true, message: "Recorded", eventId: "event", orderId: "order", codeId: "code",
    customerExternalId: "buyer", participantId: "buyer-id", referralId: "referral", referrerParticipantId: "referrer",
    rewardIds: ["reward"], rewards: [reward], duplicate: false,
  };
  let response = ack;
  const client = await receiver((_, res) => { res.end(JSON.stringify(response)); });
  expect(await client.trackPurchase(order)).toEqual({ success: true, data: ack });
  for (const change of [
    { programId: "other" }, { customerExternalId: "other" }, { orderId: "other" },
    { rewards: [{ ...reward, amountMinor: 50 }] },
    { rewards: [{ ...reward, participantId: "other" }] },
    { rewards: [{ ...reward, config: { ...config, reward: { ...config.reward, amount: 49 } } }] },
    { rewardIds: ["other"] }, { rewards: [], rewardIds: [] },
  ]) {
    response = { ...ack, ...change };
    expect((await client.trackPurchase(order)).success).toBe(false);
  }
  order.payload.referralSnapshot.commission = { basis: null, rules: [] };
  response = { ...ack, duplicate: true, rewardIds: [], rewards: [] };
  expect(await client.trackPurchase(order)).toEqual({ success: true, data: response });
});
