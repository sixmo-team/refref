// Run after P02 admission and both SDK builds, in the offline test environment.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { inspect } from "node:util";
import { packedSDKs } from "./packed-sdks.mjs";

const timestamp = "2026-10-19T00:00:00Z";
const apiKey = "fixture-key-never-log";
const cookie = "refref_refcode=old%32; refref-refcode=fresh; refref_handle=hdl_1";
const classicOK = { success: true, message: "Signup tracked successfully.", eventId: "event" };
const nativeOK = { success: true, eventId: "evt", participantId: "prt" };
const participant = { kind: "individual", externalId: "actor" };

async function receiver(t) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, method: req.method, key: req.headers["x-api-key"], body });
    const { status = 200, json, headers, stall } = fixture.reply();
    res.writeHead(status, { "content-type": "application/json", ...headers });
    if (stall) res.flushHeaders();
    else res.end(JSON.stringify(json));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const fixture = { calls, origin: `http://127.0.0.1:${server.address().port}`, reply: () => ({ json: classicOK }) };
  return fixture;
}

function frozenOrder() {
  const scope = { productId: "shop", programId: "campaign" };
  const rules = ["fixed", "percent"].map((unit, priority) => ({
    ruleId: unit, priority,
    config: {
      schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer",
      reward: { type: "cash", unit, amount: unit === "fixed" ? 0.25 : 50, currency: "RUB" },
    },
  }));
  const snapshot = {
    schemaVersion: 1, calculationVersion: 1, acceptedAt: timestamp, offerVersion: "b".repeat(64),
    attribution: { ...scope, codeId: "code", codeValue: "fresh", referrerParticipantId: "owner" },
    firstPaidOnly: false,
    pricing: {
      planCode: "plan", priceVersion: "price", currency: "RUB", baseAmountMinor: 125,
      discountAmountMinor: 24, payableAmountMinor: 101, buyerDiscountApplicable: true, buyerDiscountReason: null,
    },
    buyerDiscount: { kind: "fixed", amountMinor: 24, minPurchaseAmountMinor: null },
    commission: { basis: "payable_amount", rules },
  };
  const order = { ...scope, timestamp, payload: {
    userId: "buyer", orderId: "order", orderAmountMinor: 101, currency: "RUB",
    customer: { name: "Fixture", email: "buyer@example.test" }, referralSnapshot: snapshot,
  } };
  const ack = {
    ...scope, success: true, message: "Recorded", eventId: "event", orderId: "order",
    codeId: "code", customerExternalId: "buyer", participantId: "buyer-id", referralId: "link",
    referrerParticipantId: "owner", rewardIds: ["percent-id", "fixed-id"], duplicate: false,
    rewards: rules.map(({ ruleId, config }) => ({
      id: `${ruleId}-id`, ruleId, participantId: "owner", type: "cash", currency: "RUB",
      amountMinor: ruleId === "fixed" ? 25 : 51, config,
    })),
  };
  return { order, ack };
}

async function classicSignup(t, { legacyCjs, legacyEsm }) {
  const api = await receiver(t);
  const input = {
    timestamp: "2024-01-01T00:00:00Z", productId: "prod-123",
    payload: { userId: "user-789", refcode: "REF123", email: "test@example.com" },
  };
  for (const [sdk, prefix] of [[legacyCjs, ""], [legacyEsm, "/tracking"]]) {
    const client = new sdk.RefRefAPIClient(apiKey, api.origin + prefix);
    const missing = { timestamp: input.timestamp, payload: { email: input.payload.email } };
    assert.deepEqual(await client.trackSignup(missing), { success: false, message: "Invalid signup" });
    assert.equal(api.calls.length, 0);
    assert.deepEqual(await client.trackSignup(input), { success: true, data: { eventId: "event" } });
    const [call] = api.calls.splice(0, 1);
    assert.equal(call.method, "POST");
    assert.equal(call.path, `${prefix}/v1/track/signup`);
    assert.equal(call.key, apiKey);
    assert.deepEqual(JSON.parse(call.body), input);
    assert.equal(api.calls.length, 0);
  }
}

async function signupDeadline(t, { legacyEsm }) {
  const api = await receiver(t);
  api.reply = () => ({ stall: true });
  const client = new legacyEsm.RefRefAPIClient(apiKey, `${api.origin}/tracking`);
  const started = performance.now();
  const result = await client.trackSignup({ timestamp, productId: "shop", payload: { userId: "buyer" } });
  const elapsed = performance.now() - started;
  assert.equal(result.success, false);
  assert.ok(elapsed >= 4900 && elapsed < 6500, `signup deadline took ${elapsed} ms`);
  assert.deepEqual(api.calls.map(call => call.path), ["/tracking/v1/track/signup"]);
}

async function sdkBoundaries(t, { legacyCjs, legacyEsm, nativeCjs, nativeEsm }) {
  const first = await receiver(t);
  const second = await receiver(t);
  for (const sdk of [legacyCjs, legacyEsm, nativeCjs, nativeEsm]) {
    assert.throws(() => new sdk.RefRefAPIClient(apiKey));
    assert.throws(() => new sdk.RefRefAPIClient(apiKey, `${first.origin}/?token=key`));
    const client = new sdk.RefRefAPIClient(apiKey, first.origin);
    assert.ok(!inspect(client).includes(apiKey) && !JSON.stringify(client).includes(apiKey),
      "SDK diagnostic or serialization exposed the API key");
  }
  const direct = new legacyCjs.RefRefAPIClient(apiKey, first.origin);
  const classic = new legacyEsm.RefRefAPIClient(apiKey, `${first.origin}/tracking/`);
  const native = new nativeCjs.RefRefAPIClient(apiKey, `${first.origin}/tenant/`);
  const signup = { timestamp, productId: "shop", payload: { userId: "buyer" } };
  assert.equal((await classic.trackSignup({ projectId: "shop", participant })).success, false);
  await assert.rejects(native.trackSignup(signup));
  assert.deepEqual(first.calls, []);
  const major = { timestamp, productId: "shop", payload: { userId: "buyer", orderId: "order", orderAmount: 0.05 } };
  assert.deepEqual(await direct.trackPurchase(major), { success: true, data: { eventId: "event" } });
  assert.equal(first.calls.pop().path, "/v1/track/purchase");
  for (const json of [{ success: false, eventId: "event" }, { success: true }, { eventId: " " }]) {
    first.reply = () => ({ json });
    assert.equal((await classic.trackSignup(signup)).success, false);
    assert.equal((await classic.trackPurchase(major)).success, false);
  }
  assert.deepEqual(first.calls.splice(0).map(call => call.path), [
    "/tracking/v1/track/signup", "/tracking/v1/track/purchase",
    "/tracking/v1/track/signup", "/tracking/v1/track/purchase",
    "/tracking/v1/track/signup", "/tracking/v1/track/purchase",
  ]);
  const { order, ack } = frozenOrder();
  const resolution = {
    productId: "shop", programId: "campaign", codeId: "code", canonicalCode: "fresh",
    referrerParticipantId: "owner", firstPaidOnly: false, currency: "RUB", calculationVersion: 1,
    buyerDiscount: order.payload.referralSnapshot.buyerDiscount,
    commission: order.payload.referralSnapshot.commission,
  };
  first.reply = () => ({ json: resolution });
  const resolveRequest = { productId: "shop", programId: "campaign", customerExternalId: "buyer", code: " Fresh " };
  assert.deepEqual(await classic.resolveReferral(resolveRequest), { success: true, data: resolution });
  const lookup = first.calls.pop();
  assert.equal(lookup.path, "/tracking/v1/referrals/resolve");
  assert.deepEqual(JSON.parse(lookup.body), { ...resolveRequest, code: "fresh" });
  for (const change of [
    { programId: "other" },
    { rewardIds: ["fixed-id", "fixed-id"] },
    { rewards: [ack.rewards[0], { ...ack.rewards[1], id: "fixed-id" }] },
    { rewards: [ack.rewards[0], { ...ack.rewards[1], amountMinor: 50 }] },
  ]) {
    first.reply = () => ({ json: { ...ack, ...change } });
    assert.equal((await classic.trackPurchase(order)).success, false);
    assert.deepEqual(first.calls.splice(0).map(call => call.path), ["/tracking/v1/track/purchase"]);
  }
  first.reply = () => ({ json: ack });
  assert.deepEqual(await classic.trackPurchase(order), { success: true, data: ack });
  const call = first.calls.pop();
  assert.deepEqual(JSON.parse(call.body), order);
  assert.equal(call.key, apiKey);
  assert.equal(call.method, "POST");
  const purchase = {
    projectId: "shop", participant,
    purchase: {
      resourceType: "invoice", externalResourceId: "inv-42", paidAt: timestamp,
      currency: "USD", currencyExponent: 2, paidAmountMinor: "12000",
      taxMinor: "2000", commissionableAmountMinor: "10000",
    },
  };
  first.reply = () => ({ json: nativeOK });
  const esm = new nativeEsm.RefRefAPIClient(apiKey, first.origin);
  const nativeSignup = { projectId: "shop", participant };
  assert.deepEqual(await esm.trackSignup(nativeSignup), nativeOK);
  const [created] = first.calls.splice(0, 1);
  assert.equal(created.path, "/v1/track/events");
  assert.equal(created.key, apiKey);
  assert.deepEqual(JSON.parse(created.body), { ...nativeSignup, type: "signup" });
  first.reply = () => ({ json: { ...nativeOK, success: false } });
  await assert.rejects(esm.trackSignup(nativeSignup), nativeEsm.RefRefAPIError);
  assert.deepEqual(first.calls.splice(0).map(call => call.path), ["/v1/track/events"]);
  first.reply = () => ({ json: nativeOK });
  assert.deepEqual(await esm.trackPurchase(purchase), nativeOK);
  const sale = first.calls.pop();
  assert.equal(sale.path, "/v1/track/events");
  assert.deepEqual(JSON.parse(sale.body), { ...purchase, type: "purchase" });
  for (const json of [{ ...nativeOK, success: false }, { ...nativeOK, eventId: "" }, { message: "private-body" }]) {
    first.reply = () => ({ json });
    await assert.rejects(esm.trackPurchase(purchase), error =>
      error instanceof nativeEsm.RefRefAPIError && error.status === 200 && !inspect(error).includes("private-body"));
    assert.deepEqual(first.calls.splice(0).map(call => call.path), ["/v1/track/events"]);
  }
  const fact = { projectId: "shop", participant, type: "custom_joined", occurredAt: timestamp, sourceEventId: "joined:buyer" };
  let attempt = 0;
  first.reply = () => ++attempt === 1 ? { status: 503, json: {} } : { json: nativeOK };
  assert.deepEqual(await native.trackCustomEvent(fact), nativeOK);
  const retries = first.calls.splice(0);
  assert.deepEqual(retries.map(call => call.path), ["/tenant/v1/track/events", "/tenant/v1/track/events"]);
  assert.equal(retries[0].body, retries[1].body);
  assert.deepEqual(JSON.parse(retries[0].body), fact);
  first.reply = () => ({ json: { success: true, identificationId: "idn", handle: "hdl_1", identifiedAt: timestamp, participantId: "prt" } });
  await native.deliver({ operation: "identify", body: { projectId: "shop", participant, handle: "hdl_1" } });
  assert.equal(first.calls.pop().path, "/tenant/v1/identify");
  for (const status of [301, 302, 307, 308]) {
    first.reply = () => ({ status, headers: { location: `${second.origin}/other` } });
    assert.equal((await classic.trackSignup(signup)).success, false);
    assert.deepEqual(first.calls.splice(0).map(call => call.path), ["/tracking/v1/track/signup"]);
    await assert.rejects(native.trackSignup({ projectId: "shop", participant }), nativeCjs.RefRefAPIError);
    assert.ok(first.calls.length > 0);
    for (const retry of first.calls.splice(0)) assert.equal(retry.path, "/tenant/v1/track/events");
  }
  assert.equal(second.calls.length, 0);
}

async function cookieAndHook(t, { legacyCjs, legacyEsm, nativeEsm, betterAuth, memoryAdapter }) {
  const api = await receiver(t);
  const baseURL = "http://localhost:3000";
  const headers = new Headers({ origin: baseURL, cookie, "content-type": "application/json" });
  const credentials = { email: "shopper@example.test", name: "FixtureBuyer", password: randomUUID() };
  const request = (path, h = headers) => new Request(`${baseURL}/api/auth/${path}`, {
    method: "POST", headers: h, body: JSON.stringify(credentials),
  });
  const logs = [];
  for (const method of ["error", "warn", "log"]) {
    t.mock.method(console, method, (...args) => { logs.push(args); });
  }
  for (const source of [request("sign-up/email"), headers, { Cookie: cookie }, { headers: { cookie } }]) {
    assert.equal(legacyCjs.extractRefcodeFromRequest(source, "refref_refcode"), "old2");
    assert.equal(legacyEsm.extractRefcodeFromRequest(source), "fresh");
  }
  assert.equal(legacyCjs.extractRefcodeFromContext({ request: request("sign-up/email") }), "fresh");
  const makeAuth = (plugin) => betterAuth({
    baseURL, secret: randomUUID(), telemetry: { enabled: false },
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true }, plugins: [plugin],
  });
  const classic = (options = {}) => makeAuth(legacyEsm.refrefAnalytics({
    apiKey, apiUrl: `${api.origin}/tracking`, productId: "shop", ...options,
  }));
  const signup = (auth) => auth.api.signUpEmail({ body: credentials, headers, asResponse: true });
  const ordinary = classic();
  assert.equal((await ordinary.handler(request("sign-up/email"))).status, 200);
  assert.equal((await ordinary.handler(request("sign-in/email"))).status, 200);
  assert.deepEqual(api.calls.map(call => call.path), ["/tracking/v1/track/signup"]);
  assert.equal(JSON.parse(api.calls.pop().body).payload.refcode, "fresh");
  assert.equal((await signup(classic({ cookieName: "refref_refcode" }))).status, 200);
  assert.equal(JSON.parse(api.calls.pop().body).payload.refcode, "old2");
  assert.equal((await signup(classic({ disableSignupTracking: true }))).status, 200);
  assert.equal(api.calls.length, 0);
  const custom = [];
  assert.equal((await signup(classic({ customSignupTrack: async (data) => {
    custom.push(data);
    throw new Error(`private-callback ${data.email}`);
  } }))).status, 200);
  assert.deepEqual(custom.map(data => data.refcode), ["fresh"]);
  assert.equal(api.calls.length, 0);
  api.reply = () => ({ status: 503, json: { message: "private-response" } });
  assert.equal((await signup(classic())).status, 200);
  assert.equal(api.calls.splice(0).length, 1);
  api.reply = () => ({ json: { ...nativeOK, identified: true } });
  const native = makeAuth(nativeEsm.refrefAnalytics({
    apiKey, apiUrl: api.origin, projectId: "shop", resolveSignup: async ({ user }) => ({
      participant: { kind: "individual", externalId: user.id },
    }),
  }));
  assert.equal((await signup(native)).status, 200);
  assert.deepEqual(api.calls.map(call => call.path), ["/v1/track/events"]);
  assert.deepEqual(JSON.parse(api.calls[0].body).identify, { handle: "hdl_1" });
  const refresh = await native.handler(new Request(`${baseURL}/api/auth/refref/handle`, {
    method: "POST", headers: { origin: baseURL, cookie: "refref-refcode=fresh; refref_refcode=old" },
  }));
  assert.deepEqual(await refresh.json(), { handle: null });
  assert.equal(refresh.headers.get("set-cookie"), null);
  const diagnostics = inspect(logs, { depth: null });
  for (const sensitive of [apiKey, ...Object.values(credentials), "private-callback", "private-response", "hdl_1"]) {
    assert.ok(!diagnostics.includes(sensitive), "SDK diagnostics contained credentials or private data");
  }
}

test("packed Better Auth SDK consumers", async (t) => {
  const sdk = await packedSDKs(t);
  for (const classic of [sdk.legacyEsm, sdk.legacyCjs]) {
    for (const name of ["refrefAnalytics", "RefRefAPIClient", "extractRefcodeFromRequest", "extractRefcodeFromContext"]) {
      assert.equal(typeof classic[name], "function");
    }
    for (const name of ["referralCodeResolutionSchema", "resolveReferralRequestSchema", "referralSnapshotV1Schema", "minorPurchaseRequestSchema", "minorPurchaseResponseSchema"]) {
      assert.equal(typeof classic[name].parse, "function");
    }
  }
  for (const native of [sdk.nativeCjs, sdk.nativeEsm]) assert.equal(typeof native.RefRefAPIError, "function");
  const previous = process.env.NODE_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  for (const mode of [undefined, "staging", "production"]) {
    if (mode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = mode;
    for (const pkg of [sdk.legacyCjs, sdk.legacyEsm, sdk.nativeCjs, sdk.nativeEsm]) {
      assert.throws(() => new pkg.RefRefAPIClient(apiKey, "http://127.0.0.1"), TypeError);
    }
  }
  process.env.NODE_ENV = "test";
  await t.test("direct and partner signup validation", (t) => classicSignup(t, sdk));
  await t.test("five-second signup deadline", { timeout: 7000 }, (t) => signupDeadline(t, sdk));
  await t.test("sdkBoundaries", (t) => sdkBoundaries(t, sdk));
  await t.test("cookieAndHook", (t) => cookieAndHook(t, sdk));
});
