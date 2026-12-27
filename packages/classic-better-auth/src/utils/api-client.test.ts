import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { inspect } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import { RefRefAPIClient, type MinorPurchaseRequest, type MinorPurchaseResponse } from "../index";

async function listen(reply: RequestListener) {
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
  return `http://127.0.0.1:${address.port}`;
}

async function receiver(reply: RequestListener) {
  return new RefRefAPIClient("test-key", `${await listen(reply)}/tracking/`);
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

it.each([undefined, "staging", "production"])("requires HTTPS with NODE_ENV=%s", (mode) => {
  vi.stubEnv("NODE_ENV", mode);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const host of ["127.0.0.1", "10.0.0.2"]) {
    expect(() => new RefRefAPIClient("key", `http://${host}/tracking`)).toThrow(TypeError);
  }
  expect(new RefRefAPIClient("key", "https://api.example/tracking")).toBeInstanceOf(RefRefAPIClient);
});

it.each(["test", "development"])("allows only local HTTP with NODE_ENV=%s", (mode) => {
  vi.stubEnv("NODE_ENV", mode);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(new RefRefAPIClient("key", "http://127.0.0.1/tracking")).toBeInstanceOf(RefRefAPIClient);
  expect(() => new RefRefAPIClient("key", "http://api.example/tracking")).toThrow(TypeError);
});

it("posts a direct signup with the server key and supplied refcode", async () => {
  const calls: unknown[] = [];
  const base = await listen((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      calls.push([req.method, req.url, req.headers["x-api-key"], JSON.parse(body)]);
      res.end('{"eventId":"event-123"}');
    });
  });
  const input = {
    timestamp: "2024-01-01T00:00:00Z", productId: "prod-123",
    payload: { userId: "user-789", refcode: "REF123" },
  };
  expect(await new RefRefAPIClient("server-key", base).trackSignup(input)).toEqual({
    success: true, data: { eventId: "event-123" },
  });
  expect(calls).toEqual([["POST", "/v1/track/signup", "server-key", input]]);
});

it("reports HTTP 400 without exposing a plain-text error body", async () => {
  const base = await listen((_, res) => { res.writeHead(400).end("Bad Request: private@example.test"); });
  const result = await new RefRefAPIClient("key", base).trackSignup(signup);
  expect(result).toMatchObject({ success: false, statusCode: 400, message: expect.stringContaining("400") });
  expect(inspect(result)).not.toContain("private@example.test");
});

it("fails a lost signup connection without replaying the POST", async () => {
  const paths: string[] = [];
  const base = await listen((req, res) => {
    paths.push(req.url!);
    req.on("end", () => res.destroy());
  });
  const result = await new RefRefAPIClient("server-key", base).trackSignup(signup);
  expect(result).toEqual({ success: false, message: "Tracking request failed" });
  expect(paths).toEqual(["/v1/track/signup"]);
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

const sensitive = "transport-person+private@example.test";

it.each([
  { title: "valid JSON", status: 200, body: { eventId: "evt", email: sensitive }, success: true },
  { title: "numeric event ID", status: 200, body: { eventId: 42, email: sensitive }, success: false },
  { title: "upstream error", status: 500, body: { error: sensitive }, success: false },
])("handles signup $title without retaining or logging response PII", async ({ status, body, success }) => {
  const diagnostics = vi.spyOn(console, "error");
  onTestFinished(() => { diagnostics.mockRestore(); });
  let requests = 0;
  const client = await receiver((_, res) => {
    requests++;
    res.writeHead(status).end(JSON.stringify(body));
  });
  const result = await client.trackSignup({ timestamp, productId: "shop", payload: { userId: "buyer" } });
  expect(result.success).toBe(success);
  if (success) expect(result).toEqual({ success: true, data: { eventId: "evt" } });
  else expect(result.data).toBeUndefined();
  expect(inspect([result, diagnostics.mock.calls], { depth: null })).not.toContain(sensitive);
  expect(requests).toBe(1);
});

it("rejects a 2xx signup failure, empty event ID and unavailable service", async () => {
  let body: unknown = { success: false, eventId: "evt" };
  let status = 200;
  let requests = 0;
  const client = await receiver((_, res) => {
    requests++;
    res.writeHead(status).end(JSON.stringify(body));
  });
  expect((await client.trackSignup(signup)).success).toBe(false);
  body = { success: true, eventId: "" };
  expect((await client.trackSignup(signup)).success).toBe(false);
  status = 503;
  body = { code: "UNAVAILABLE", message: "private@example.test" };
  const failure = await client.trackSignup(signup);
  expect(failure).toMatchObject({ success: false, statusCode: 503, code: "UNAVAILABLE" });
  expect(JSON.stringify(failure)).not.toContain("private@example.test");
  expect(requests).toBe(3);
});

it.each([true, false])("caps valid JSON at 256 KiB (chunked=%s)", async (chunked) => {
  const limit = 256 * 1024;
  let extra = 0;
  const client = await receiver((_, res) => {
    const head = `{"eventId":"evt","name":"${sensitive}`;
    const tail = '"}';
    const bytes = limit + extra++;
    if (!chunked) res.setHeader("content-length", bytes);
    res.write(head);
    res.end("x".repeat(bytes - head.length - tail.length) + tail);
  });
  expect(await client.trackSignup(signup)).toEqual({ success: true, data: { eventId: "evt" } });
  const oversized = await client.trackSignup(signup);
  expect(oversized.success).toBe(false);
  expect(inspect(oversized)).not.toContain(sensitive);
});

it("rejects a signup redirect without sending credentials to its target", async () => {
  let received = 0;
  const target = await listen((_, res) => {
    received++;
    res.end('{"eventId":"wrong"}');
  });
  const client = await receiver((_, res) => {
    res.writeHead(302, { location: `${target}/other` }).end(sensitive);
  });
  const result = await client.trackSignup(signup);
  expect(result.success).toBe(false);
  expect(inspect(result)).not.toContain(sensitive);
  expect(received).toBe(0);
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
  let closed: Promise<unknown> | undefined;
  const client = await receiver((req, res) => {
    paths.push(req.url!);
    closed = once(res, "close");
    res.writeHead(200).write("{");
    controller.abort();
  });
  expect((await client.resolveReferral(resolve, { signal: controller.signal })).success).toBe(false);
  await closed;
  expect(paths).toEqual(["/tracking/v1/referrals/resolve"]);
});

it("aborts a stalled signup response at the five-second SDK deadline", async () => {
  const paths: string[] = [];
  let closed: Promise<unknown> | undefined;
  const client = await receiver((req, res) => {
    paths.push(req.url!);
    closed = once(res, "close");
    res.writeHead(200, { "content-type": "application/json" });
    res.flushHeaders();
  });
  const started = performance.now();
  const result = await client.trackSignup(signup);
  const elapsed = performance.now() - started;
  expect(result.success).toBe(false);
  expect(elapsed).toBeGreaterThanOrEqual(4900);
  expect(elapsed).toBeLessThan(6500);
  expect(inspect(result, { depth: null })).not.toContain("test-key");
  await closed;
  expect(paths).toEqual(["/tracking/v1/track/signup"]);
}, 7000);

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
  order.payload.referralSnapshot.commission.rules.push({ ruleId: "other", priority: 2, config });
  const second = { ...reward, ruleId: "other", id: "second" };
  response = { ...ack, rewardIds: ["reward", "second"], rewards: [reward, { ...second, id: "reward" }] };
  expect((await client.trackPurchase(order)).success).toBe(false);
  response.rewards = [reward, second];
  expect(await client.trackPurchase(order)).toEqual({ success: true, data: response });
  response = { ...ack, rewards: [], rewardIds: [] };
  expect((await client.trackPurchase(order)).success).toBe(false);
  order.payload.referralSnapshot.commission = { basis: null, rules: [] };
  order.payload.orderId = "buyer-only";
  order.payload.userId = "other-buyer";
  expect((await client.trackPurchase(order)).success).toBe(false);
  response = { ...ack, orderId: "buyer-only", customerExternalId: "other-buyer", duplicate: true, rewardIds: [], rewards: [] };
  expect(await client.trackPurchase(order)).toEqual({ success: true, data: response });
});
