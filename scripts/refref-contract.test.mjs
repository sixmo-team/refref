// Default: Node built-ins and ephemeral loopback sockets ONLY. Select exactly
// one admitted service profile with REFREF_BRIDGE_PROFILE=operator|hono|offer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID as id } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { frozenBoundary, offerReplays, operatorIsNotAProvider, reconcileFrozen, runIsolated, verifyFixture, verifyOffer, verifyPartnerLink } from "./partner-consumer.mjs";

async function listen(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, method: req.method, headers: req.headers, body: body && JSON.parse(body) });
    const [status, value, headers] = respond(requests.at(-1), requests.length);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(value));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

const acceptedAt = "2026-01-02T00:00:00.000Z";
const timestamp = "2026-01-03T00:00:00.000Z";
const code = "abc123";
const scope = () => ({ productId: id(), programId: id() });
function frozen(basis = "payable_amount") {
  const seller = scope();
  const codeId = id(), referrerParticipantId = id(), orderId = id(), userId = id(), ruleId = id();
  const config = {
    schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer", conditions: { firstPaidOnly: true },
    reward: { type: "cash", currency: "RUB", amount: 50, unit: "percent" },
  };
  const pricing = {
    planCode: "standard", priceVersion: "v1", currency: "RUB", baseAmountMinor: 101, discountAmountMinor: 51,
    payableAmountMinor: 50, buyerDiscountApplicable: true, buyerDiscountReason: null,
  };
  const referralSnapshot = {
    schemaVersion: 1, calculationVersion: 1, firstPaidOnly: true, offerVersion: "f".repeat(64), acceptedAt,
    attribution: { ...seller, codeId, codeValue: code, referrerParticipantId }, pricing,
    buyerDiscount: { kind: "fixed", amountMinor: 51, minPurchaseAmountMinor: null },
    commission: { basis, rules: basis ? [{ ruleId, priority: 1, config }] : [] },
  };
  const customer = { name: "Fixture", email: `${id()}@example.test` };
  const purchase = { ...seller, timestamp, payload: { userId, orderId, customer, orderAmountMinor: 50, currency: "RUB", referralSnapshot } };
  const reward = {
    id: id(), ruleId, participantId: referrerParticipantId, type: "cash", currency: "RUB", config,
    amountMinor: basis === "base_amount" ? 51 : 25,
  };
  const ack = {
    ...seller, success: true, message: "Purchase tracked successfully.", duplicate: false,
    eventId: id(), referralId: id(), participantId: id(), customerExternalId: userId, codeId, referrerParticipantId, orderId,
    rewards: basis ? [reward] : [], rewardIds: basis ? [reward.id] : [],
  };
  return { purchase, ack };
}

function post(origin, purchase, signal = AbortSignal.timeout(5000)) {
  return [`${origin}/tracking/v1/track/purchase`, {
    method: "POST", redirect: "error", signal, body: JSON.stringify(purchase),
    headers: { "content-type": "application/json", "x-api-key": id() },
  }];
}

const profile = process.env.REFREF_BRIDGE_PROFILE;
if (profile !== undefined) {
  test("P08 isolated service contract (never a local fixture)", async (t) => {
    const manifest = await runIsolated(profile);
    assert.equal(manifest.status, "passed");
    t.diagnostic(JSON.stringify(manifest));
  });
} else {
  test("local frozenConsumer: lose the first ACK and reject drift even if the caller mutates its saved profile", async (t) => {
    const { purchase, ack } = frozen();
    const duplicate = { ...ack, duplicate: true };
    const { origin, requests } = await listen(t, (_, n) => [200, n === 1 ? ack : duplicate]);
    const probe = frozenBoundary(purchase, [25]);
    const send = (fault) => probe.send(...post(origin, purchase), fault);
    await assert.rejects(send("lost"), /lost ACK/);
    const original = purchase.payload.customer;
    purchase.payload.customer = { name: "Replacement", email: `${id()}@example.test` };
    await assert.rejects(send(), /saved purchase/);
    purchase.payload.customer = original;
    assert.equal(requests.length, 1);
    assert.equal((await (await send("extra")).json()).unexpected, true);
    assert.equal((await (await send("amount")).json()).rewards[0].amountMinor, 26);
    const replay = await (await send()).json();
    assert.deepEqual(replay, duplicate);
    assert.equal(requests.length, 4);
    for (const r of requests) assert.deepEqual(r.body, purchase);
  });

  test("local frozenConsumer: recovery requires the original tenant, checkout, contact, terms and receipt after restart", async (t) => {
    const { purchase, ack } = frozen();
    const duplicate = { ...ack, duplicate: true };
    const { origin, requests } = await listen(t, (_, n) => [200, n === 1 ? ack : duplicate]);
    const original = frozenBoundary(purchase, [25]);
    await assert.rejects(original.send(...post(origin, purchase), "lost"), /lost ACK/);
    // Closed evidence from the first exchange, not a second preview or the new owner's profile.
    const prior = JSON.parse(JSON.stringify({ purchase: requests[0].body, ack: original.receipt }));
    for (const change of [
      p => { p.payload.userId = id(); },
      p => { p.payload.orderId = id(); },
      p => { p.payload.customer.name = "New owner"; },
      p => { p.payload.customer.email = `${id()}@example.test`; },
      p => { p.timestamp = p.timestamp.replace("000Z", "0001Z"); },
      p => { p.payload.referralSnapshot.offerVersion = "a".repeat(64); },
      p => { p.payload.referralSnapshot.attribution.programId = p.programId = id(); },
    ]) {
      const altered = structuredClone(purchase);
      change(altered);
      assert.throws(() => frozenBoundary(altered, [25], prior), /prior/);
    }
    for (const field of ["orderId", "customerExternalId", "codeId", "productId", "programId", "referrerParticipantId"])
      assert.throws(() => frozenBoundary(purchase, [25], { ...prior, ack: { ...ack, [field]: id() } }), /prior/);
    const resumed = frozenBoundary(purchase, [25], prior);
    prior.ack.eventId = id();
    prior.purchase.payload.customer.name = "Replacement";
    const replay = await (await resumed.send(...post(origin, purchase))).json();
    assert.equal(resumed.observed, 1);
    assert.deepEqual(replay, duplicate);
    assert.deepEqual(requests.map(r => [r.method, r.body]), [["POST", purchase], ["POST", purchase]]);
  });

  test("local frozenConsumer: no forward on incomplete or contradictory accepted facts", () => {
    for (const change of [
      p => { delete p.payload.customer; },
      p => { p.payload.customer = { name: "New owner" }; },
      p => { p.payload.customer.actorId = id(); },
      p => { p.payload.actorUserId = id(); },
      p => { p.productId = id(); },
      p => { p.payload.referralSnapshot.firstPaidOnly = false; },
      p => { p.payload.referralSnapshot.commission.rules[0].config.conditions.firstPaidOnly = false; },
      p => { p.payload.referralSnapshot.pricing.baseAmountMinor++; },
      p => { p.payload.referralSnapshot.pricing.currency = "EUR"; },
      p => { p.timestamp = "2026-01-01T00:00:00.000Z"; },
    ]) {
      const { purchase } = frozen();
      change(purchase);
      assert.throws(() => frozenBoundary(purchase, [25]), /saved purchase/);
    }
  });

  test("local frozenConsumer: exact prior base, no invented buyer-only reward, no re-pricing", async (t) => {
    for (const [basis, amounts] of [["base_amount", [51]], [null, []]]) {
      const { purchase, ack } = frozen(basis);
      ack.duplicate = true;
      const { origin } = await listen(t, () => [200, ack]);
      const prior = structuredClone({ purchase, ack });
      if (basis) assert.throws(() => frozenBoundary(purchase, [51]), /historical/);
      const response = await frozenBoundary(purchase, amounts, prior).send(...post(origin, purchase));
      assert.deepEqual(await response.json(), ack);
      await assert.rejects(frozenBoundary(purchase, amounts, { ...prior, ack: { ...ack, eventId: id() } }).send(...post(origin, purchase)), /replay/);
      if (basis) assert.throws(() => frozenBoundary(purchase, [25], prior), /reward/);
      else {
        ack.rewardIds.push(id());
        await assert.rejects(frozenBoundary(purchase, [], prior).send(...post(origin, purchase)), /reward/);
      }
    }
  });

  test("local proof: the first replay preserves F buyer, referral and rule-to-reward links, not row order", () => {
    const { purchase, ack } = frozen("base_amount");
    const rules = purchase.payload.referralSnapshot.commission.rules;
    rules.push({ ...rules[0], priority: 2, ruleId: "second-rule" });
    ack.rewards.push({ ...ack.rewards[0], id: "second-reward", ruleId: "second-rule" });
    ack.rewardIds.push("second-reward");
    const prior = structuredClone(ack);
    const amounts = [51, 51];
    const restore = ack => frozenBoundary(purchase, amounts, { purchase, ack });
    const { verify } = restore(prior);
    ack.duplicate = true;
    ack.rewards.reverse();
    assert.equal(verify(ack).eventId, prior.eventId);
    ack.rewardIds.reverse();
    assert.equal(verify(ack).referralId, prior.referralId);
    for (const key of ["eventId", "participantId", "referralId"]) {
      assert.throws(() => verify({ ...ack, [key]: "different" }), /replay/);
      assert.throws(() => restore({ ...prior, [key]: undefined }), /prior/);
    }
    const [a, b] = ack.rewards;
    assert.throws(() => verify({ ...ack, rewards: [{ ...a, id: b.id }, { ...b, id: a.id }] }), /replay/);
    assert.throws(() => restore({ ...prior, rewards: undefined }), /reward/);
    assert.throws(() => restore({ ...prior, rewards: [a, a] }), /reward/);
  });

  test("local frozenConsumer: HTTP 200 cannot confirm a mismatched or expanded ACK", async (t) => {
    const { purchase, ack } = frozen();
    const bad = [
      { extra: 1 }, { duplicate: true }, { customerExternalId: id() }, { orderId: id() }, { productId: id() },
      { participantId: ack.referrerParticipantId }, { rewardIds: [id()] },
      ...[{ amountMinor: 51 }, { amountMinor: "25" }, { ruleId: id() }, { participantId: id() }, { extra: true }, { config: {} }]
        .map((change) => ({ rewards: [{ ...ack.rewards[0], ...change }] })),
    ];
    const { origin } = await listen(t, (_, n) => [200, { ...ack, ...bad[n - 1] }]);
    for (const mutation of bad) {
      await assert.rejects(frozenBoundary(purchase, [25]).send(...post(origin, purchase)), /ACK|reward|replay/, Object.keys(mutation).join());
    }
  });

  test("local frozenConsumer: refuse redirects, oversize JSON, a missing endpoint and an aborted request", async (t) => {
    const { purchase } = frozen();
    const { origin, requests } = await listen(t, (_, n) => [
      [307, {}, { location: "/wrong-target" }], [200, "x".repeat(262145)], [404, { code: "NOT_FOUND" }],
    ][n - 1]);
    const send = (signal) => frozenBoundary(purchase, [25]).send(...post(origin, purchase, signal));
    await assert.rejects(send(), /fetch failed|redirect/);
    await assert.rejects(send(), /size/);
    await assert.rejects(send(), /404/);
    await assert.rejects(send(AbortSignal.abort()), { name: "AbortError" });
    assert.deepEqual(requests.map((r) => r.path), Array(3).fill("/tracking/v1/track/purchase"));
  });

  test("local operatorIsNotAProvider: scoped classic, portal acceptance and manual approval without a payout", async (t) => {
    const live = { ...scope(), key: id() }, sandbox = { ...scope(), key: id() };
    const f = { live, sandbox, foreignKey: id(), workspaceId: id(), ownerCookie: `session=${id()}`, adminCookie: `session=${id()}`,
      ownerUserId: id(), adminUserId: id(), termsId: id(), code, participantId: id() };
    const signup = { eventId: id(), success: true, message: "Signup tracked successfully." };
    const purchase = { eventId: id(), success: true, message: "Purchase tracked successfully." };
    const row = {
      id: id(), projectId: live.productId, programId: live.programId, participantId: f.participantId,
      eventId: purchase.eventId, rewardType: "cash", currency: "RUB", amountMinor: "325",
      status: "pending_disbursal", disbursedAt: null, payoutManaged: true,
    };
    const project = `/apps/v1/workspaces/${f.workspaceId}/projects/${live.productId}/partner`;
    const portal = `/apps/v1/partner/programs/${live.programId}`;
    const rewards = `${project}/rewards?page=1&pageSize=10&sort=createdAt&direction=desc`;
    const owned = { programId: live.programId, codeId: id(), code, isActive: true };
    const participation = { programId: live.programId, projectId: live.productId, programName: "Readers", codes: [owned] };
    const terms = { programId: live.programId, projectId: live.productId, termsId: f.termsId };
    const summary = { projectId: live.productId, programs: [{ programId: live.programId, codes: [owned], acceptances: [{ termsId: f.termsId }] }] };
    let approved = false, returned = false;
    const { origin, requests } = await listen(t, (r) => {
      const key = r.headers["x-api-key"];
      switch (r.path) {
        case `/tracking/v1/programs/${sandbox.programId}`: return [200, { success: true, data: { id: sandbox.programId, productId: sandbox.productId } }];
        case `/tracking/v1/programs/${live.programId}`: return [404, { code: "NOT_FOUND" }];
        case "/tracking/v1/track/signup": return [200, signup];
        case "/tracking/v1/track/purchase": return key === live.key ? [200, purchase] : [403, { code: "FORBIDDEN" }];
        case "/tracking/v1/referrals/resolve": return [403, { code: "FORBIDDEN" }];
        case rewards: return [200, { rows: [approved ? { ...row, status: "approved" } : row], total: 1 }];
        case `${portal}/participation`: return [200, { ...participation, ...(returned ? { state: "joined" } : { state: "join", rules: terms }) }];
        case `${portal}/join`: returned = true; return [200, owned];
        case `/apps/v1/partner/projects/${live.productId}/summary`: return [200, summary];
        case `${project}/commissions/${row.id}/decision`:
          approved = true;
          return [200, { id: row.id, status: "approved", disbursedAt: null, payoutManaged: true }];
        default: return [404, {}];
      }
    });
    const result = await operatorIsNotAProvider(f, origin);
    assert.deepEqual(result, { signup: signup.eventId, purchase: purchase.eventId, reward: row.id });
    const purchases = requests.filter((r) => r.path.endsWith("/purchase"));
    assert.deepEqual(purchases.map((r) => r.headers["x-api-key"]), [live.key, f.foreignKey, sandbox.key, live.key]);
    const first = purchases[0].body;
    assert.equal(first.payload.userId, requests.find((r) => r.path.endsWith("/signup")).body.payload.userId);
    assert.deepEqual(first.payload, { userId: first.payload.userId, orderId: first.payload.orderId, orderAmount: 100, currency: "RUB" });
    for (const request of purchases) assert.deepEqual(request.body, first);
    assert.deepEqual(requests.find((r) => r.path.endsWith("/join")).body, { termsId: f.termsId, acceptRules: true, code });
    assert.deepEqual(requests.find((r) => r.path.endsWith("/decision")).body, { status: "approved" });
    for (const r of requests) {
      assert.equal(r.headers.authorization, undefined);
      if (r.path.startsWith("/tracking/")) {
        assert.equal(r.headers.cookie, undefined);
        assert.equal(r.headers["x-refref-user"], undefined);
      } else {
        assert.equal(r.headers["x-api-key"], undefined);
        assert.equal(r.headers["x-refref-user"], r.path.startsWith(project) ? f.adminUserId : f.ownerUserId);
        assert.equal(r.headers.cookie, r.path.startsWith(project) ? f.adminCookie : f.ownerCookie);
      }
    }
    approved = returned = false;
    summary.programs[0].acceptances[0].termsId = id();
    await assert.rejects(operatorIsNotAProvider(f, origin), /terms/);
    assert.equal(approved, false);
    returned = false;
    terms.projectId = sandbox.productId;
    await assert.rejects(operatorIsNotAProvider(f, origin), /terms/);
    assert.equal(returned, false);
    assert.equal(approved, false);
    await assert.rejects(operatorIsNotAProvider({ ...f, ownerUserId: f.adminUserId }, origin), /scopes/);
  });

  test("local operator: no signup after an exposed Live program; 202 and extra fields cannot acknowledge signup", async (t) => {
    const live = { ...scope(), key: id() }, sandbox = { ...scope(), key: id() };
    const f = { live, sandbox, foreignKey: id(), workspaceId: id(), ownerCookie: id(), adminCookie: id(),
      ownerUserId: id(), adminUserId: id(), termsId: id(), code, participantId: id() };
    const ack = { success: true, eventId: id(), message: "Accepted" };
    for (const [liveStatus, signupStatus, expected] of [[200, 200, /HTTP 200/], [404, 202, /HTTP 202/], [404, 200, /classic ACK/]]) {
      const { origin, requests } = await listen(t, (r) => {
        if (r.path.endsWith(sandbox.programId)) return [200, { success: true, data: { id: sandbox.programId, productId: sandbox.productId } }];
        if (r.path.endsWith(live.programId)) return [liveStatus, {}];
        if (r.path.endsWith("/resolve")) return [403, {}];
        if (r.path.endsWith("/signup")) return [signupStatus, { ...ack, duplicate: true }];
        return [500, {}];
      });
      await assert.rejects(operatorIsNotAProvider(f, origin), expected);
      assert.equal(requests.some(r => r.path.endsWith("/purchase")), false);
      assert.equal(requests.some(r => r.path.endsWith("/signup")), liveStatus === 404);
    }
  });

  test("local probes do not implicitly select an isolated service, credentials or origin", async () => {
    await assert.rejects(operatorIsNotAProvider({}), /loopback/);
    await assert.rejects(operatorIsNotAProvider({}, "http://127.0.0.1:1234@outside.invalid"), /loopback/);
    await assert.rejects(runIsolated("other"), /isolated/);
  });

  test("local proof: a signed profile pins exact fixture bytes, not just parsed JSON", () => {
    const bytes = Buffer.from('{"synthetic":true}');
    const manifest = { profile: "operator", revision: "a".repeat(40), fixtureSha256: createHash("sha256").update(bytes).digest("hex") };
    assert.deepEqual(verifyFixture("operator", manifest, bytes), { synthetic: true });
    assert.throws(() => verifyFixture("offer", manifest, bytes), /manifest/);
    assert.throws(() => verifyFixture("operator", { ...manifest, revision: "unpinned" }, bytes), /manifest/);
    assert.throws(() => verifyFixture("operator", { ...manifest, path: "/tmp/other" }, bytes), /manifest/);
    assert.throws(() => verifyFixture("operator", manifest, Buffer.from(`${bytes}\n`)), /manifest/);
    assert.throws(() => verifyFixture("hono", { ...manifest, profile: "hono" }, bytes), /manifest/);
    const current = { ...manifest, profile: "hono", revision: "f835d3c97b0351c2ee44be1635a0cb6eeb6cef53",
      mobileRevision: "b467744992087eea8f92aa573715b52da39e3727",
      sourceSha256: "2d27ee098c0305b7d1dba52ab2f79e7858a8bc4f9ea04687842acc8d1b235e6c" };
    const previous = { ...manifest, profile: "hono", revision: "ea5f3e1b490f54b30be45fff2293cfc49794ced2",
      mobileRevision: "106cc4689e025b24e1205115c4f51b584d6772aa",
      sourceSha256: "2bded0e983015d709f8200b5b810b0ee70fa126afebae7a730df0ab6e962740b" };
    const partial = { "consumers/h/packages/runtime/src/payment-events/service.ts": "a".repeat(64) };
    const db = (role, suffix = "a") => `postgresql://marketing_${role}:local@127.0.0.1:5432/refref_h_test_${suffix.repeat(32)}`;
    function verify(data, manifest = current) {
      const fixture = Buffer.from(JSON.stringify(data));
      verifyFixture("hono", { ...manifest, fixtureSha256: createHash("sha256").update(fixture).digest("hex") }, fixture, partial);
    }
    const roles = { postgresUrl: db("api"), postgresWorkerUrl: db("worker") };
    assert.throws(() => verify(roles), /source/);
    assert.throws(() => verify(roles, previous), /source/);
    assert.throws(() => verify(roles, { ...current, mobileRevision: previous.mobileRevision }), /revision/);
    assert.throws(() => verify({ postgresUrl: db("api") }, previous), /database/);
    assert.throws(() => verify(roles, { ...current, mobileRevision: "08daa618fa986e94de3e40b5e9872e444112e339" }), /revision/);
    for (const change of [{ postgresUrl: db("worker") }, { postgresWorkerUrl: db("api") },
      { postgresWorkerUrl: undefined }, { postgresWorkerUrl: db("worker", "b") },
      { postgresWorkerUrl: db("worker").replace("127.0.0.1", "outside.invalid") }])
      assert.throws(() => verify({ ...roles, ...change }), /database/);
  });

  test("local frozenConsumer: only a fresh claim can confirm a lost ACK; invalid ACKs stay in review", async () => {
    const { purchase, ack } = frozen();
    const { userId: tenantId, orderId: checkoutId } = purchase.payload;
    const checkout = { tenantId, id: checkoutId, amountMinor: 50, refrefEventId: null, lastReconciledAt: null };
    const first = { tenantId, checkoutId, kind: "frozen", leaseOwner: id() };
    async function run(change = {}, fault = "lost") {
      const leases = [[first], ...(fault === "lost" ? [[{ ...first, leaseOwner: id(), ...change.second }]] : []), []];
      if (change.first) leases[0] = change.first;
      let claimed, authority, error = null, saved = checkout;
      const worker = {
        withWorkerAuthority: async (scope, action) => {
          authority = scope;
          try { return await action(); } finally { authority = null; }
        },
        billing: {
          async claimPendingReconciliations({ providers }) {
            assert.deepEqual(providers, []);
            const batch = leases.shift();
            [claimed] = batch;
            return batch;
          },
          async getCheckoutSession(tenant, order) {
            assert.deepEqual(authority, { kind: "checkout", checkoutId });
            assert.deepEqual([tenant, order], [tenantId, checkoutId]);
            return saved;
          },
          async completeReconciliationAttempt(claim, code) {
            if (claim.leaseOwner !== claimed.leaseOwner || change.expired) return 0;
            saved = { ...saved, lastReconciledAt: timestamp };
            error = code;
            return 1;
          },
        },
        pool: { async query() { return { rows: [{ error, delay: error ? 0 : null }] }; } },
      };
      const job = {
        checkout, faults: fault === "lost" ? ["lost", null] : [fault],
        consumer(mode) {
          return {
            service: { async synchronizeCheckout(tenant, order, owner) {
              assert.deepEqual(authority, { kind: "checkout", checkoutId });
              assert.deepEqual([tenant, order, owner], [tenantId, checkoutId, claimed.leaseOwner]);
              if (change.mutate) saved = { ...saved, amountMinor: 49 };
              if (mode) return change.failure ?? (mode === "lost" ? "retry" : "review");
              saved = { ...saved, refrefEventId: change.wrongAck ? id() : ack.eventId };
              error = null;
              return change.recovery ?? "confirmed";
            } },
            verify: async () => ack,
          };
        },
      };
      await reconcileFrozen(worker, [job]);
      return { event: saved.refrefEventId, error };
    }
    assert.deepEqual(await run(), { event: ack.eventId, error: null });
    for (const fault of ["extra", "amount"])
      assert.deepEqual(await run({}, fault), { event: null, error: "PAYMENT_REVIEW_REQUIRED" });
    for (const firstBatch of [[], [first, first], ...[{ tenantId: id() }, { checkoutId: id() }, { kind: "bank" },
      { kind: "recover" }, { leaseOwner: "" }].map(change => [{ ...first, ...change }])])
      await assert.rejects(run({ first: firstBatch }), /claim/);
    for (const change of [{ second: first }, { expired: true }, { mutate: true }, { failure: "confirmed" },
      { failure: "review" }, { wrongAck: true }, { recovery: "retry" }])
      await assert.rejects(run(change), /claim|lease|checkout|reconciliation/);
    await assert.rejects(run({ failure: "retry" }, "amount"), /reconciliation/);
  });

  test("local proof: direct H child invocation cannot supply a fixture via stdin", () => {
    const script = fileURLToPath(new URL("./partner-consumer.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [script, "--h-client"], {
      env: { REFREF_BRIDGE_VM: "isolated" }, input: '{"postgresUrl":"never-print-this"}', encoding: "utf8",
    });
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    assert.match(child.stderr, /^P08 denied or failed; requires an admitted isolated fixture\n$/);
  });

  test("local partner link: no product bearer, query, fragment, downgraded or alternate host", () => {
    const program = id(), url = `https://app.refref.test:4310/participant-portal/join/${program}`;
    assert.equal(verifyPartnerLink(url, program), url);
    for (const candidate of [`${url}?jwt=x`, `${url}#`, url.replace("https", "http"), url.replace("app.", "app@other."), url + "x"])
      assert.throws(() => verifyPartnerLink(candidate, program), /join/);
  });

  test("local post-G: bind the agreed invoice, not a checkout, and check full paid results and both refund identities", () => {
    const f = offerFixture("paid");
    const first = f.steps.find((s) => s.action === "settle");
    const second = f.steps.at(-1);
    assert.equal(verifyOffer(f).applicationId, first.response.applicationId);
    for (const [where, change] of [
      [first.request, { orderId: f.steps[1].request.checkoutId }], [first.request, { paidMinor: 1000 }],
      [first.request, { paidMinor: "999" }], [first.response, { purchase: null }], [first.response, { termsId: id() }],
      [first.response.purchase.rewards[0], { amountMinor: "102" }], [first.response, { extra: true }],
      [second.response, { externalOperationId: id() }], [second.response, { state: "review" }],
      [f.steps[1].request, { customerExternalId: id() }], [f.steps[0].response, { buyerDiscount: { kind: "none" } }],
    ]) {
      const before = { ...where };
      Object.assign(where, change);
      assert.throws(() => verifyOffer(f), /offer/i, Object.keys(change).join());
      for (const key of Object.keys(change)) delete where[key];
      Object.assign(where, before);
    }
  });

  test("local post-G: a matching ledger and replay are not evidence of different terms or a payment by the referrer", () => {
    for (const change of [p => { p.paidMinor = "999"; }, p => { p.participantId = p.referrerParticipantId; },
      p => { p.rewards[0].config.reward.amount = 99; }, p => { p.rewards.push(structuredClone(p.rewards[0])); },
      p => { p.customer = { email: "unrequested@example.test" }; }]) {
      const f = offerFixture("paid");
      change(f.expectedPurchase);
      for (const s of f.steps.filter(s => s.action === "settle")) s.response.purchase = structuredClone(f.expectedPurchase);
      assert.throws(() => verifyOffer(f), /offer/i);
    }
    const expired = offerFixture("zero");
    expired.steps[0].response.validUntil = expired.steps[0].request.periodStart;
    assert.throws(() => verifyOffer(expired), /offer/i);
  });

  test("local post-G: derive fixed and half-up percentage even when ledger and both ACKs agree", () => {
    for (const [unit, amount, expected] of [["fixed", 1.23, "123"], ["percent", 10.05, "101"]]) {
      const f = offerFixture("paid");
      const purchases = [f.expectedPurchase, ...f.steps.slice(3, 5).map(s => s.response.purchase)];
      Object.assign(f.steps[0].response.commission.rules[0].config.reward, { unit, amount });
      for (const { rewards: [row] } of purchases) {
        Object.assign(row.config.reward, { unit, amount });
        row.amountMinor = expected;
      }
      assert.equal(verifyOffer(f).kind, "paid");
      for (const p of purchases) p.rewards[0].amountMinor = "100";
      assert.throws(() => verifyOffer(f), /offer/i);
    }
  });

  test("local post-G: closed benefit invoice must cover the agreed period with zero effect", () => {
    const f = offerFixture("closedZero");
    assert.equal(verifyOffer(f).kind, "zero");
    for (const change of [
      x => { x.steps[2].request.agreedMinor = "1"; },
      x => { x.steps[2].request.periodEnd = "2026-02-04T00:00:00.000Z"; },
      x => { x.expectedGrant = null; },
      x => { x.steps.push(offerFixture("grant").steps[2]); },
    ]) {
      const altered = structuredClone(f);
      change(altered);
      assert.throws(() => verifyOffer(altered), /offer/i);
    }
  });

  test("local proof: a grant uses the independently agreed term and calendar, not just positive duration", () => {
    const f = offerFixture("grant");
    const grant = f.steps.at(-1).request;
    assert.equal(verifyOffer(f).kind, "grant");
    for (const change of [
      { startsAt: "2026-01-04T00:00:00.000Z" },
      { endsAt: "2026-01-04T00:00:00.000Z" },
      { endsAt: "2027-01-03T00:00:00.000Z" },
    ]) {
      const altered = structuredClone(f);
      Object.assign(altered.steps.at(-1).request, change);
      assert.throws(() => verifyOffer(altered), /offer/i);
    }
    assert.throws(() => verifyOffer({ ...f, expectedGrant: null }), /offer/i);
    f.steps[0].response.accessGrant.benefitTerm = "P1Y";
    assert.throws(() => verifyOffer(f), /offer/i);
    f.steps[0].response.accessGrant.benefitTerm = "P1M";
    grant.startsAt = f.steps[0].request.periodStart = f.steps[1].request.periodStart = "2026-01-04T00:00:00.000Z";
    grant.endsAt = "2026-02-04T00:00:00.000Z";
    assert.throws(() => verifyOffer(f), /offer/i);
  });

  test("local proof: adjustment instants must be real UTC seconds at most millisecond precision", () => {
    const f = offerFixture("paid");
    const refund = f.steps.at(-1).request;
    for (const suffix of ["", ".1", ".12", ".123"]) {
      refund.occurredAt = `2028-02-29T23:59:59${suffix}Z`;
      assert.equal(verifyOffer(f).kind, "paid");
    }
    for (const invalid of ["2026-01-03T00:00:00.1234Z", "2026-02-29T00:00:00Z", "2026-01-03T24:00:00Z",
      "2026-01-03T00:00Z", "2026-01-03T00:00:00+00:00", "2026-01-03 00:00:00Z"]) {
      refund.occurredAt = invalid;
      assert.throws(() => verifyOffer(f), /offer/i, invalid);
    }
  });

  test("local post-G: replay only terminal commands and refuse a second new application", async (t) => {
    const input = { paid: offerFixture("paid"), zero: offerFixture("zero"), release: offerFixture("release") };
    const [paid, refundA, refundB] = [3, 5, 6].map(i => input.paid.steps[i]);
    const cases = [paid, refundA, refundB, input.zero.steps[3], input.release.steps[2]];

    const credential = ({ scope: { productId, programId } }, action) =>
      ({ projectId: productId, programId, actions: [action], key: id() });
    input.credentials = [credential(input.paid, "settle"), credential(input.paid, "adjust"), credential(input.zero, "settle"),
      credential(input.release, "release")];
    const { origin, requests } = await listen(t, (req, n) => {
      const grant = input.credentials.find(g => g.key === req.headers["x-api-key"]);
      const action = req.path.split("/").at(-1);
      if (!grant || grant.projectId !== req.body.productId || grant.programId !== req.body.programId ||
        !grant.actions.includes(action)) return [403, {}];
      if (n > cases.length) return [200, paid.response];
      const { response } = cases[n - 1];
      return [200, action === "release" ? response : { ...response, duplicate: true }];
    });
    for (const change of [
      c => { c[1].key = c[0].key; }, c => { c[1].actions.push("settle"); },
      c => { c[1].programId = id(); }, c => { c.at(-1).projectId = id(); }, c => { c.pop(); },
    ]) {
      const credentials = structuredClone(input.credentials);
      change(credentials);
      await assert.rejects(offerReplays({ ...input, credentials }, origin), /Offer credential/);
    }
    await assert.rejects(offerReplays({ ...input, zero: offerFixture("closedZero") }, origin), /missing Offer scenario/);
    await assert.rejects(offerReplays({ ...input, zero: offerFixture("grant") }, origin), /missing Offer scenario/);
    assert.equal(requests.length, 0);
    const receipts = await offerReplays(input, origin);
    assert.deepEqual(receipts, [
      paid.response.applicationId, refundA.response.adjustmentId, refundB.response.adjustmentId,
      input.zero.steps[3].response.applicationId, input.release.steps[2].response.reservationId,
    ]);
    const actions = ["settle", "adjust", "adjust", "settle", "release"];
    assert.deepEqual(requests.map(r => r.path), actions.map(a => `/tracking/v1/offer/${a}`));
    for (const [i, r] of requests.entries()) {
      assert.equal(r.method, "POST");
      assert.equal(r.headers.cookie, undefined);
      assert.deepEqual(r.body, cases[i].request);
    }
    await assert.rejects(offerReplays(input, origin), /replay drift/);
    assert.equal(requests.length, cases.length + 1);
  });

  test("local post-G: zero is not a payment or grant, and release requires definitive closure", () => {
    for (const kind of ["grant", "zero", "closedZero", "release"]) {
      const f = offerFixture(kind);
      assert.equal(verifyOffer(f).reservationId, f.steps[1].response.reservationId);
      const last = f.steps.at(-1);
      if (kind === "release") last.request.noLiveBenefit = false;
      else last.response.purchase = { eventId: id() };
      assert.throws(() => verifyOffer(f), /offer/i);
    }
  });

  test("local proof: the benefit is required only when there is no commission or grant", () => {
    const paid = offerFixture("paid");
    paid.steps[0].response.buyerOffer = false;
    assert.equal(verifyOffer(paid).kind, "paid");
    const zero = offerFixture("zero");
    zero.steps[0].response.buyerOffer = false;
    assert.throws(() => verifyOffer(zero), /offer/i);
  });
}

function offerFixture(kind) {
  const closed = kind === "grant" || kind === "closedZero";
  if (kind === "closedZero") kind = "zero";
  const seller = { ...scope(), customerExternalId: id() };
  const termsId = id(), codeId = id(), reservationId = id(), applicationId = id(), assignmentId = id(), orderId = `inv_${id()}`;
  const period = { applyAt: acceptedAt, planVersion: "standard-v1", periodStart: timestamp };
  const terms = {
    codeId, termsId, canonicalCode: code, referrerParticipantId: id(), validFrom: acceptedAt, validUntil: null,
    eligiblePlans: ["standard-v1"], minMinor: null, combine: "allow", usage: "oncePerTenantCode", firstPaidOnly: false,
    buyerOffer: !closed, accessGrant: closed ? { closedPlanRef: id(), benefitTerm: "P1M" } : null,
    commission: kind === "paid" ? { basis: "payable_amount", rules: [{ ruleId: id(), priority: 1, config: {
      schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer",
      reward: { type: "cash", unit: "percent", amount: 10.1, currency: "RUB" },
    } }] } : null,
  };
  const steps = [];
  const add = (action, input, response) => steps.push({ action, request: { ...seller, ...input }, response });
  add("resolve", { code, ...period }, terms);
  add("reserve", { ...period, codeId, termsId, checkoutId: id(), consentId: id(), paidHistory: "none", historyEvidenceId: id() }, { reservationId, state: "reserved", termsId });
  const end = "2026-02-03T00:00:00.000Z";
  let expectedPurchase = null;
  if (kind === "release") {
    add("release", { reservationId, closureEvidenceId: id(), closedAt: timestamp, unpaid: true, noLiveLink: true, noLiveBenefit: true, noPayableInvoice: true }, { reservationId, state: "released" });
  } else if (kind === "grant") {
    add("grant", { reservationId, assignmentId, closedPlanRef: terms.accessGrant.closedPlanRef, startsAt: timestamp, endsAt: end, evidenceId: id() }, { reservationId, applicationId, assignmentId, kind, duplicate: false, purchase: null });
  } else {
    const paidMinor = kind === "paid" ? "1000" : "0";
    add("bind", { reservationId, invoiceId: orderId, periodStart: timestamp, periodEnd: end, currency: "RUB", agreedMinor: paidMinor }, { reservationId, invoiceId: orderId, state: "bound" });
    if (kind === "paid") expectedPurchase = {
      eventId: id(), referralId: id(), participantId: id(), referrerParticipantId: terms.referrerParticipantId,
      paidMinor, currency: "RUB", rewards: [{ id: id(), ruleId: terms.commission.rules[0].ruleId,
        type: "cash", config: structuredClone(terms.commission.rules[0].config),
        participantId: terms.referrerParticipantId, amountMinor: "101", currency: "RUB" }],
    };
    const settle = { reservationId, orderId, kind, currency: "RUB", paidMinor, confirmedAt: timestamp, evidenceId: id() };
    const ack = { reservationId, orderId, codeId, termsId, applicationId, kind, duplicate: false, purchase: structuredClone(expectedPurchase) };
    add("settle", settle, ack);
    add("settle", settle, { ...structuredClone(ack), duplicate: true });
    if (kind === "paid") for (const amountMinor of ["300", "200"]) {
      const externalOperationId = id();
      add("adjust", { resourceType: "invoice", orderId, externalOperationId, kind: "refund", currency: "RUB", amountMinor, occurredAt: timestamp, evidenceId: id() }, { adjustmentId: id(), orderId, externalOperationId, state: "applied", duplicate: false });
    }
  }
  const expectedGrant = closed ? {
    closedPlanRef: terms.accessGrant.closedPlanRef, benefitTerm: "P1M",
    periodStart: "2026-01-03T00:00:00.000Z", periodEnd: "2026-02-03T00:00:00.000Z",
  } : null;
  return { scope: seller, expectedPurchase, expectedGrant, steps };
}
