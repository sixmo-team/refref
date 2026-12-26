// Run after P02 admission and both SDK builds, in the offline test environment.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";

const root = resolve(import.meta.dirname, "..");
const classicName = "@refref/better-auth";
const nativeName = "@refrefhq/better-auth";
const classicDir = join(root, "packages/classic-better-auth");
const nativeDir = join(root, "packages/refref-better-auth");
const manifest = async (dir) => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));

// Reuse only declared dependencies from the admitted, frozen installation.
// Do not install a second unfrozen graph or link the workspace node_modules.
async function linkPackage(source, target, name) {
  const link = join(target, "node_modules", name);
  await mkdir(dirname(link), { recursive: true });
  await symlink(await realpath(join(source, "node_modules", name)), link, "dir");
}
async function packedSDKs(t) {
  const dir = await mkdtemp(join(tmpdir(), "refref-consumer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.ok(!dir.startsWith(`${root}/`), "TMPDIR must be outside the checkout");
  await writeFile(join(dir, "package.json"), JSON.stringify({ private: true }));
  await linkPackage(classicDir, dir, "better-auth");
  await linkPackage(classicDir, dir, "@types/node");
  for (const [name, cwd] of [[classicName, classicDir], [nativeName, nativeDir]]) {
    const pkg = await manifest(cwd);
    assert.equal(pkg.name, name);
    if (name === classicName) assert.notEqual(pkg.version, "0.1.0");
    const before = new Set(await readdir(dir));
    execFileSync("pnpm", ["pack", "--pack-destination", dir], {
      cwd,
      env: {
        ...process.env,
        COREPACK_ENABLE_NETWORK: "0",
        npm_config_offline: "true",
        npm_config_ignore_scripts: "true",
      },
      stdio: "inherit",
    });
    const archives = (await readdir(dir)).filter((file) => !before.has(file) && file.endsWith(".tgz"));
    assert.equal(archives.length, 1);
    const pkgDir = join(dir, "node_modules", name);
    await mkdir(pkgDir, { recursive: true });
    execFileSync("tar", ["-xzf", join(dir, archives[0]), "--strip-components=1", "-C", pkgDir]);
    const packed = await manifest(pkgDir);
    assert.equal(packed.name, name);
    assert.deepEqual(packed.peerDependencies, { "better-auth": "^1.7.32" });
    for (const dep of Object.keys(packed.dependencies)) {
      assert.ok(!dep.startsWith("@refref/"), `private dependency ${dep}`);
      await linkPackage(cwd, pkgDir, dep);
    }
    for (const file of await readdir(join(pkgDir, "dist"), { recursive: true })) {
      assert.ok(!file.endsWith(".map"));
      if (/\.[cm]?[jt]s$/.test(file)) {
        const artifact = await readFile(join(pkgDir, "dist", file), "utf8");
        assert.doesNotMatch(artifact, /["']@refref\/(?:api-contracts|types)(?:\/|["'])/);
      }
    }
  }
  const consumer = `
    import * as F from '@refref/better-auth';
    import * as U from '@refrefhq/better-auth';
    import type { BetterAuthPlugin } from 'better-auth';
    declare const config: F.RefRefPluginOptions;
    const plugin: BetterAuthPlugin = F.refrefAnalytics({ ...config, customSignupTrack: async (data: F.SignupTrackingData) => { data.refcode?.toUpperCase(); } });
    const client = new F.RefRefAPIClient(config.apiKey, config.apiUrl);
    declare const signup: F.SignupTrackingPayload;
    declare const major: F.PurchaseTrackingPayload;
    declare const minor: F.MinorPurchaseRequest;
    const snapshot: F.ReferralSnapshotV1 = F.referralSnapshotV1Schema.parse(minor.payload.referralSnapshot);
    const captured: Promise<F.TrackingResponse> = client.trackSignup(signup);
    const event: Promise<F.TrackingEventData | undefined> = client.trackPurchase(major).then(result => result.data);
    const purchase: Promise<F.ReferralApiResult<F.MinorPurchaseResponse>> = client.trackPurchase(F.minorPurchaseRequestSchema.parse(minor));
    const resolve: Promise<F.ReferralApiResult<F.ReferralCodeResolution>> = client.resolveReferral(F.resolveReferralRequestSchema.parse({}), { signal: AbortSignal.timeout(100) });
    F.minorPurchaseResponseSchema.parse({}); F.referralCodeResolutionSchema.parse({});
    F.extractRefcodeFromContext({ headers: new Headers() }); F.extractRefcodeFromRequest(new Request('https://shop.example/'));
    const native = new U.RefRefAPIClient(config.apiKey, config.apiUrl);
    declare const delivery: U.RefRefDelivery;
    declare const identify: U.IdentifyInput;
    declare const fact: U.SignupTrackingPayload;
    declare const opts: U.RefRefPluginOptions;
    declare const user: U.SignupUser;
    declare const group: U.SignupOrganization;
    const data: U.SignupTrackingData = { participant: { kind: 'individual', externalId: user.id } };
    const result: Promise<U.TrackingResponse> = native.trackSignup(fact);
    native.deliver(delivery); native.identify(identify); U.refrefAnalytics(opts);
    native.trackCustomEvent({ projectId: group.id, type: 'custom_joined', ...data, occurredAt: '2026-01-01T00:00:00Z', sourceEventId: 'joined:1' });
    // @ts-expect-error a native fact is not a classic envelope
    client.trackSignup(fact);
    // @ts-expect-error a credential destination is mandatory
    new U.RefRefAPIClient(config.apiKey);
  `;
  for (const ext of ["mts", "cts"]) await writeFile(join(dir, `consumer.${ext}`), consumer);
  const compiler = join(classicDir, "node_modules/typescript");
  execFileSync(process.execPath, [join(compiler, (await manifest(compiler)).bin.tsc),
    "--noEmit", "--strict", "--module", "NodeNext", "--target", "ES2022", "--types", "node",
    "consumer.mts", "consumer.cts"], { cwd: dir, stdio: "inherit" });
  const loader = join(dir, "consumer.mjs");
  await writeFile(loader, `
    export * as legacyEsm from '${classicName}';
    export * as nativeEsm from '${nativeName}';
    export { betterAuth } from 'better-auth';
    export { memoryAdapter } from 'better-auth/adapters/memory';
  `);
  const require = createRequire(loader);
  return { ...await import(pathToFileURL(loader)), legacyCjs: require(classicName), nativeCjs: require(nativeName) };
}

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
  }
  const direct = new legacyCjs.RefRefAPIClient(apiKey, first.origin);
  const classic = new legacyEsm.RefRefAPIClient(apiKey, `${first.origin}/tracking/`);
  const native = new nativeCjs.RefRefAPIClient(apiKey, `${first.origin}/tenant/`);
  const signup = { timestamp, productId: "shop", payload: { userId: "buyer" } };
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
  assert.deepEqual(await esm.trackPurchase(purchase), nativeOK);
  const sale = first.calls.pop();
  assert.equal(sale.path, "/v1/track/events");
  assert.deepEqual(JSON.parse(sale.body), { ...purchase, type: "purchase" });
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
