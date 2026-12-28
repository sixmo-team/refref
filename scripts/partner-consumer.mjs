// P08 consumer probes. No credentials, targets or loaders from the operator's
// environment. The H client and its dependencies live in a separate signed tree.
import { fork, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual as same } from "node:util";

const app = "https://app.refref.test:4310";
const gateway = "http://refref-gateway:8080/tracking";
const consumers = "/admission/consumers";
const hRoot = `${consumers}/h`;
const source = "/run/refref-source";
const controller = `${source}/scripts/partner-consumer.mjs`;
const node = "/opt/refref/bin/node";
const env = { PATH: "/usr/bin:/bin", NODE_ENV: "test" };
const childEnv = { ...env, REFREF_BRIDGE_VM: "isolated", TSX_TSCONFIG_PATH: `${hRoot}/tsconfig.json`, TSX_DISABLE_CACHE: "1" };
const admitted = Symbol("admitted");
const limit = 256 * 1024;
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const guid = value => typeof value === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value);
const local = origin => /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin);

// Never include rejected values (keys, contacts, URLs or response bodies) in diagnostics.
function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
function exact(value, fields) {
  const keys = fields.split(" ");
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
async function readJson(response, status = 200) {
  if (response.status !== status) {
    await response.body?.cancel();
    throw new Error(`unexpected HTTP ${response.status}`);
  }
  check(/^application\/json(?:;|$)/i.test(response.headers.get("content-type")), "expected JSON");
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= limit, "response size limit");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  return { bytes, value: JSON.parse(bytes.toString("utf8")) };
}
async function request(url, headers, body, status) {
  const response = await fetch(url, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: body ? { ...headers, "content-type": "application/json" } : headers,
    body: body && JSON.stringify(body),
  });
  return (await readJson(response, status)).value;
}

export function verifyPartnerLink(url, programId) {
  check(id(programId) && url === `${app}/participant-portal/join/${programId}`, "unexpected partner join URL");
  return url;
}

// A wire observer, not a second implementation of H pricing or its Zod client.
// Compare the actual outbound request to the independently saved checkout, and
// the server's receipt to that checkout and to the first wire receipt. Inject
// faults only *after* reading the complete successful response from the server.
export function frozenBoundary(input, expectedAmounts, prior, mode) {
  // A mutable H profile (or a reused object after the lost ACK) must never
  // become the reference against which we check its own next delivery.
  const saved = structuredClone(input);
  const amounts = [...expectedAmounts];
  const { productId, programId, payload, timestamp } = saved;
  const { userId, orderId, customer, referralSnapshot: snapshot } = payload;
  const { codeId, referrerParticipantId } = snapshot.attribution;
  const { rules, basis } = snapshot.commission;
  const pricing = snapshot.pricing;
  check(exact(saved, "productId programId timestamp payload") &&
    exact(payload, "userId orderId customer orderAmountMinor currency referralSnapshot") &&
    guid(userId) && guid(orderId) && [productId, programId, codeId, referrerParticipantId].every(id) &&
    productId === snapshot.attribution.productId && programId === snapshot.attribution.programId &&
    exact(customer, "name email") && typeof customer.name === "string" && customer.name.trim().length > 0 &&
    customer.name.length <= 200 && typeof customer.email === "string" && /^[^@\s]+@example\.test$/.test(customer.email) &&
    Date.parse(snapshot.acceptedAt) <= Date.parse(timestamp) && snapshot.firstPaidOnly === true &&
    payload.currency === "RUB" && pricing.currency === payload.currency && payload.orderAmountMinor > 0 &&
    payload.orderAmountMinor === pricing.payableAmountMinor && pricing.baseAmountMinor - pricing.discountAmountMinor === pricing.payableAmountMinor &&
    (rules.length ? basis === "base_amount" || basis === "payable_amount" : basis === null) &&
    rules.length === amounts.length && rules.length <= 32 && new Set(rules.map(r => r.ruleId)).size === rules.length &&
    rules.every(r => id(r.ruleId) && r.config.conditions?.firstPaidOnly === true && r.config.reward.currency === "RUB") &&
    amounts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 9_999_999_999), "invalid saved purchase");
  check(prior || basis !== "base_amount" ||
    !rules.some(rule => rule.config.reward.unit === "percent"), "historical percentage requires prior evidence");
  let observed = 0;
  function rewards(receipt, stored) {
    check(Array.isArray(receipt.rewardIds) && Array.isArray(receipt.rewards), "invalid reward lists");
    const ids = new Set(receipt.rewardIds);
    check(ids.size === rules.length && receipt.rewardIds.length === ids.size && receipt.rewards.length === ids.size, "invalid reward set");
    for (const [i, rule] of rules.entries()) {
      const row = receipt.rewards.find(r => r.ruleId === rule.ruleId);
      check(id(row?.id) && ids.delete(row.id) && same(row, {
        id: row.id, ruleId: rule.ruleId, participantId: referrerParticipantId, type: "cash",
        amountMinor: amounts[i], currency: "RUB", config: rule.config,
      }), "invalid frozen reward");
      if (stored) check(stored.rewards.find(r => r.ruleId === rule.ruleId)?.id === row.id, "changed frozen replay");
    }
  }
  function receipt(ack, reason) {
    check(exact(ack, "success message eventId productId programId orderId participantId referralId referrerParticipantId customerExternalId codeId rewardIds rewards duplicate") &&
      ack.success === true && typeof ack.message === "string" && ack.message.length <= 512 &&
      [ack.eventId, ack.participantId, ack.referralId].every(id) && ack.participantId !== referrerParticipantId &&
      ack.productId === productId && ack.programId === programId && ack.customerExternalId === userId &&
      ack.codeId === codeId && ack.referrerParticipantId === referrerParticipantId && ack.orderId === orderId &&
      typeof ack.duplicate === "boolean", reason);
  }
  // An ID list alone cannot prove the original tenant, checkout or contact.
  // Recovery uses the signed request/ACK pair, never a new owner's identity.
  let stored;
  if (prior !== undefined) {
    check(exact(prior, "purchase ack") && same(prior.purchase, saved), "invalid prior F purchase");
    receipt(prior.ack, "invalid prior F receipt");
    rewards(prior.ack);
    stored = structuredClone(prior.ack);
  }
  function verify(ack) {
    receipt(ack, "invalid frozen ACK");
    check(ack.duplicate === Boolean(stored) && (!stored || (ack.eventId === stored.eventId &&
      ack.participantId === stored.participantId && ack.referralId === stored.referralId)), "invalid frozen replay");
    rewards(ack, stored);
    return ack;
  }
  return {
    get observed() { return observed; },
    get receipt() { return structuredClone(stored); },
    verify,
    async send(url, init, fault) {
      const target = new URL(url);
      check((mode === admitted ? target.origin === "http://refref-gateway:8080" : local(target.origin)) &&
        url === `${target.origin}/tracking/v1/track/purchase` && init.method === "POST" && init.redirect === "error" &&
        init.signal && exact(init.headers, "x-api-key content-type") && init.headers["x-api-key"] && init.headers["content-type"] === "application/json" &&
        same(JSON.parse(init.body), saved), "drift from saved purchase");
      const { bytes, value: ack } = await readJson(await fetch(url, init));
      verify(ack);
      stored ??= ack;
      observed++;
      if (fault === "lost") throw new Error("lost ACK after commit");
      if (fault === "extra") return Response.json({ ...ack, unexpected: true });
      if (fault === "amount") {
        const invalid = structuredClone(ack);
        invalid.rewards[0].amountMinor++;
        return Response.json(invalid);
      }
      return new Response(bytes, { headers: { "content-type": "application/json" } });
    },
  };
}

// A fresh merchant project, an enrolled owner with a prior terms version, and
// one fixed 3.25 RUB cash rule on purchase. No banking or H credentials here.
export async function operatorIsNotAProvider(f, target) {
  check(target === admitted || local(target), "operator target must be loopback");
  const loopback = target === admitted ? undefined : target;
  const { live, sandbox, foreignKey, workspaceId, adminCookie, ownerCookie, adminUserId, ownerUserId, code, termsId, participantId } = f;
  check([live.productId, live.programId, sandbox.productId, sandbox.programId, workspaceId, termsId, participantId, adminUserId, ownerUserId].every(id) &&
    adminUserId !== ownerUserId &&
    live.productId !== sandbox.productId && live.programId !== sandbox.programId && live.key && sandbox.key &&
    foreignKey && new Set([live.key, sandbox.key, foreignKey]).size === 3 &&
    ownerCookie && adminCookie && ownerCookie !== adminCookie, "invalid operator scopes");
  const tracking = `${loopback ?? "https://partner.refref.test:4310"}/tracking/v1`;
  const core = `${loopback ?? "https://core.refref.test:4310"}/apps/v1`;
  const track = (key, path, body, status) => request(`${tracking}/${path}`, { "x-api-key": key }, body, status);
  const owner = { cookie: ownerCookie, origin: app, "x-refref-user": ownerUserId };
  const admin = { cookie: adminCookie, origin: app, "x-refref-user": adminUserId };
  const portal = (path, body) => request(`${core}/partner/programs/${live.programId}/${path}`, owner, body);
  const merchant = (path, body) => request(`${core}/workspaces/${workspaceId}/projects/${live.productId}/partner/${path}`, admin, body);
  const own = await track(sandbox.key, `programs/${sandbox.programId}`);
  check(own.success && own.data.id === sandbox.programId && own.data.productId === sandbox.productId, "sandbox read");
  await track(sandbox.key, `programs/${live.programId}`, undefined, 404);
  const scope = { productId: live.productId, programId: live.programId };
  const userId = randomUUID();
  await track(live.key, "referrals/resolve", { ...scope, code, customerExternalId: userId }, 403);
  const event = async (type, input) => {
    const ack = await track(live.key, `track/${type}`, input);
    check(exact(ack, "success message eventId") && ack.success === true && typeof ack.message === "string" && id(ack.eventId), "classic ACK");
    return ack;
  };
  const signup = await event("signup", { ...scope, timestamp: new Date().toISOString(), payload: { userId, refcode: code } });
  const order = { ...scope, timestamp: new Date().toISOString(), payload: { userId, orderId: randomUUID(), currency: "RUB", orderAmount: 100 } };
  const purchase = await event("purchase", order);
  check(purchase.eventId !== signup.eventId, "classic event collision");
  const reward = async (status) => {
    const page = await merchant("rewards?page=1&pageSize=10&sort=createdAt&direction=desc");
    const row = page.rows[0];
    check(page.total === 1 && page.rows.length === 1 && id(row.id) && row.eventId === purchase.eventId &&
      row.projectId === live.productId && row.programId === live.programId && row.participantId === participantId &&
      row.status === status && row.rewardType === "cash" && row.currency === "RUB" && row.amountMinor === "325" &&
      row.payoutManaged === true && row.disbursedAt === null, "merchant reward projection");
    return row.id;
  };
  const rewardId = await reward("pending_disbursal");
  await track(foreignKey, "track/purchase", order, 403);
  await track(sandbox.key, "track/purchase", order, 403);
  check(same(await event("purchase", order), purchase) && await reward("pending_disbursal") === rewardId, "classic replay");
  const participation = await portal("participation");
  const inScope = value => value?.projectId === live.productId && value.programId === live.programId;
  const owned = participation.codes.find(c => c.code === code && c.programId === live.programId && c.isActive === true);
  check(inScope(participation) && participation.state === "join" && inScope(participation.rules) &&
    participation.rules.termsId === termsId && id(owned?.codeId), "current terms unavailable");
  const joined = await portal("join", { termsId, acceptRules: true, code });
  const reread = await portal("participation");
  // "joined" alone also describes an archived program. Check the actual
  // owner's acceptance history before making the merchant decision.
  const summary = await request(`${core}/partner/projects/${live.productId}/summary`, owner);
  const program = summary.programs.find(p => p.programId === live.programId);
  check(same(joined, owned) && inScope(reread) && reread.state === "joined" && reread.codes.some(c => same(c, owned)) &&
    summary.projectId === live.productId && program?.codes.some(c => same(c, owned)) &&
    program.acceptances.some(a => a.termsId === termsId), "terms not accepted");
  const decision = await merchant(`commissions/${rewardId}/decision`, { status: "approved" });
  check(same(decision, { id: rewardId, status: "approved", disbursedAt: null, payoutManaged: true }) &&
    await reward("approved") === rewardId, "approval must not disburse");
  return { signup: signup.eventId, purchase: purchase.eventId, reward: rewardId };
}

// Post-G only: validate isolated P05/P06 exchanges against each other and the
// independent paid ledger projection. Never send these commands from H's R key.
export function verifyOffer({ scope, expectedPurchase, expectedGrant, steps }) {
  const require = ok => check(ok, "inconsistent Offer exchange");
  const minor = n => typeof n === "string" && n.length <= 19 && /^(0|[1-9]\d*)$/.test(n) && BigInt(n) <= 9223372036854775807n;
  // Match referralInstantSchema without loading packages in this controller.
  const instant = s => {
    if (typeof s !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(s)) return false;
    const date = new Date(s);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === s.slice(0, 19);
  };
  const opaque = s => typeof s === "string" && s.trim().length && s.length <= 200 && !s.includes("\0");
  function commissionMinor({ type, amount, unit }, paid) {
    require(type === "cash" && Number.isFinite(amount) && amount > 0);
    const [whole, fraction = ""] = String(amount).split(".");
    if (unit === "fixed") {
      require(amount >= 0.01 && amount < 100_000_000 && fraction.length <= 2);
      return String(BigInt(whole + fraction.padEnd(2, "0")));
    }
    require(unit === "percent" && amount <= 100 && fraction.length <= 6 && amount >= 0.000001);
    const rate = BigInt(whole + fraction.padEnd(6, "0"));
    return String((BigInt(paid) * rate + 50_000_000n) / 100_000_000n);
  }
  require(exact(scope, "productId programId customerExternalId") && Object.values(scope).every(opaque) && guid(scope.customerExternalId));
  let index = 0;
  function take(action, fields, responseKeys) {
    const step = steps[index++];
    require(step?.action === action && exact(step.request, `productId programId customerExternalId ${fields}`) &&
      Object.entries(scope).every(([k, v]) => step.request[k] === v) && exact(step.response, responseKeys));
    for (const [k, v] of Object.entries(step.request)) {
      if (k.endsWith("Id")) require(opaque(v));
      if (k.endsWith("At") || k.startsWith("period")) require(instant(v));
    }
    return [step.request, step.response];
  }
  const [preview, terms] = take("resolve", "code applyAt planVersion periodStart",
    "codeId canonicalCode referrerParticipantId termsId validFrom validUntil eligiblePlans minMinor combine usage firstPaidOnly meteroidOfferCode accessGrant commission");
  const { codeId, termsId, accessGrant, meteroidOfferCode } = terms;
  require([codeId, termsId, terms.referrerParticipantId, preview.planVersion].every(opaque) &&
    /^[a-z0-9]{3,32}$/.test(terms.canonicalCode) && terms.canonicalCode === preview.code.trim().toLowerCase() &&
    terms.usage === "oncePerTenantCode" && typeof terms.firstPaidOnly === "boolean" &&
    ["allow", "exclude"].includes(terms.combine) && (terms.minMinor === null || minor(terms.minMinor)) &&
    (terms.eligiblePlans === null || (Array.isArray(terms.eligiblePlans) && terms.eligiblePlans.includes(preview.planVersion))) &&
    [preview.applyAt, preview.periodStart].every(value =>
      (terms.validFrom === null || (instant(terms.validFrom) && Date.parse(terms.validFrom) <= Date.parse(value))) &&
      (terms.validUntil === null || (instant(terms.validUntil) && Date.parse(value) < Date.parse(terms.validUntil)))) &&
    (meteroidOfferCode === null || opaque(meteroidOfferCode)) &&
    (accessGrant === null || (meteroidOfferCode === null && terms.commission === null && terms.minMinor === null &&
      exact(accessGrant, "closedPlanRef benefitTerm") && Object.values(accessGrant).every(opaque) &&
      /^P[1-9]\d{0,3}[DMY]$/.test(accessGrant.benefitTerm))));
  const [intent, reservation] = take("reserve", "checkoutId codeId termsId applyAt planVersion periodStart consentId paidHistory historyEvidenceId", "reservationId state termsId");
  const { reservationId } = reservation;
  require(opaque(reservationId) && reservation.state === "reserved" && reservation.termsId === termsId && intent.termsId === termsId &&
    intent.codeId === codeId && ["applyAt", "planVersion", "periodStart"].every(k => intent[k] === preview[k]) &&
    ["none", "paid", "unknown"].includes(intent.paidHistory) && (!terms.firstPaidOnly || intent.paidHistory === "none"));
  // Compare both forms of closed benefit with the independently agreed calendar.
  const agreedPeriod = periodEnd => same(expectedGrant, { ...accessGrant, periodStart: intent.periodStart, periodEnd });
  let bind;
  if (steps[index]?.action === "bind") {
    const [input, result] = take("bind", "reservationId invoiceId periodStart periodEnd currency agreedMinor", "reservationId invoiceId state");
    require((!accessGrant || (input.agreedMinor === "0" && agreedPeriod(input.periodEnd))) &&
      input.reservationId === reservationId && input.invoiceId !== intent.checkoutId &&
      input.currency === "RUB" && minor(input.agreedMinor) && input.periodStart === intent.periodStart &&
      Date.parse(input.periodStart) < Date.parse(input.periodEnd) && same(result, { reservationId, invoiceId: input.invoiceId, state: "bound" }));
    bind = input;
  }
  let ack;
  if (steps[index]?.action === "release") {
    const [input, result] = take("release", "reservationId closureEvidenceId closedAt unpaid noLiveLink noLiveBenefit noPayableInvoice", "reservationId state");
    require(input.reservationId === reservationId && ["unpaid", "noLiveLink", "noLiveBenefit", "noPayableInvoice"].every(k => input[k] === true) &&
      same(result, { reservationId, state: "released" }));
    ack = result;
  } else if (accessGrant && !bind) {
    const [input, result] = take("grant", "reservationId assignmentId closedPlanRef startsAt endsAt evidenceId", "reservationId applicationId assignmentId kind duplicate purchase");
    require(input.reservationId === reservationId && input.closedPlanRef === accessGrant.closedPlanRef &&
      input.startsAt === intent.periodStart && agreedPeriod(input.endsAt) &&
      Date.parse(input.startsAt) < Date.parse(input.endsAt) && opaque(result.applicationId) &&
      same(result, { reservationId, applicationId: result.applicationId, assignmentId: input.assignmentId, kind: "grant", duplicate: false, purchase: null }));
    ack = result;
  } else {
    const settle = () => take("settle", "reservationId orderId kind currency paidMinor confirmedAt evidenceId", "reservationId orderId codeId termsId applicationId kind duplicate purchase");
    const [input, result] = settle();
    const { kind, orderId } = input;
    require(bind && orderId === bind.invoiceId && input.reservationId === reservationId && input.currency === "RUB" &&
      input.paidMinor === bind.agreedMinor && kind === (input.paidMinor === "0" ? "zero" : "paid") && opaque(result.applicationId));
    if (kind === "paid") {
      const purchase = expectedPurchase;
      const rules = terms.commission?.rules ?? [];
      require((terms.commission === null || (terms.commission?.basis === "payable_amount" && Array.isArray(rules) &&
        rules.length > 0 && rules.length <= 32 && new Set(rules.map(r => r.ruleId)).size === rules.length)) &&
        exact(purchase, "eventId referralId participantId referrerParticipantId currency paidMinor rewards") &&
        [purchase.eventId, purchase.referralId, purchase.participantId].every(opaque) && purchase.paidMinor === input.paidMinor &&
        purchase.currency === input.currency && purchase.participantId !== terms.referrerParticipantId &&
        purchase.referrerParticipantId === terms.referrerParticipantId && Array.isArray(purchase.rewards) &&
        purchase.rewards.length === rules.length && new Set(purchase.rewards.map(r => r.id)).size === rules.length &&
        purchase.rewards.every((r, i) => exact(r, "id ruleId participantId type amountMinor currency config") &&
          opaque(r.id) && opaque(r.ruleId) && r.ruleId === rules[i].ruleId && r.participantId === terms.referrerParticipantId &&
          r.type === "cash" && r.config?.reward?.currency === input.currency && same(r.config, rules[i].config) &&
          r.amountMinor === commissionMinor(rules[i].config.reward, input.paidMinor) && r.currency === input.currency));
    } else require(expectedPurchase === null);
    require(same(result, { reservationId, orderId, codeId, termsId, applicationId: result.applicationId, kind, duplicate: false, purchase: expectedPurchase }));
    const [again, replay] = settle();
    require(same(input, again) && same(replay, { ...result, duplicate: true }));
    const operations = new Set(), adjustments = new Set();
    let refunded = 0n;
    while (index < steps.length) {
      const [refund, applied] = take("adjust", "resourceType orderId externalOperationId kind currency amountMinor occurredAt evidenceId", "adjustmentId orderId externalOperationId state duplicate");
      const { externalOperationId } = refund;
      require(kind === "paid" && refund.resourceType === "invoice" && refund.orderId === orderId && refund.kind === "refund" &&
        refund.currency === "RUB" && minor(refund.amountMinor) && refund.amountMinor !== "0" && !operations.has(externalOperationId) &&
        opaque(applied.adjustmentId) && !adjustments.has(applied.adjustmentId) &&
        same(applied, { adjustmentId: applied.adjustmentId, orderId, externalOperationId, state: "applied", duplicate: false }));
      refunded += BigInt(refund.amountMinor);
      require(refunded <= BigInt(input.paidMinor));
      operations.add(externalOperationId);
      adjustments.add(applied.adjustmentId);
    }
    ack = result;
  }
  require(index === steps.length);
  return ack;
}

async function expectCode(promise, code) {
  try {
    await promise;
  } catch (error) {
    check(error.code === code, "unexpected H failure");
    return;
  }
  throw new Error("H accepted invalid response");
}

// Only the matching signed source export can select a contract. These are
// compatibility inputs, not an R decision or permission to operate H.
export const consumerPins = Object.freeze({
  historical: Object.freeze({
    H: "c183924c755c0c8149352948d78aa755e5659969", M: "08daa618fa986e94de3e40b5e9872e444112e339",
    sourceSha256: "97eece99d79909e1a1b2cd4a9c7dd2b3c2e934ebc225f8bbe76e742448c8c81b",
  }),
  current: Object.freeze({
    H: "f835d3c97b0351c2ee44be1635a0cb6eeb6cef53", M: "b467744992087eea8f92aa573715b52da39e3727",
    sourceSha256: "2d27ee098c0305b7d1dba52ab2f79e7858a8bc4f9ea04687842acc8d1b235e6c",
  }),
  previous: Object.freeze({
    H: "ea5f3e1b490f54b30be45fff2293cfc49794ced2", M: "106cc4689e025b24e1205115c4f51b584d6772aa",
    sourceSha256: "2bded0e983015d709f8200b5b810b0ee70fa126afebae7a730df0ab6e962740b",
  }),
});

// Mirror the frozen branch of H's worker, never its provider polling. A
// review is terminal: invalid-ACK cases have their own paid fixtures. Only
// retryable failures may return, after H's persisted backoff, on a new lease.
export async function reconcileFrozen({ billing, pool, withWorkerAuthority }, jobs) {
  const pending = new Map(jobs.map(job => [job.checkout.id, job]));
  check(pending.size === jobs.length, "duplicate checkout");
  const results = [];
  const previous = new Map();
  for (let round = 0; ; round++) {
    const claims = await billing.claimPendingReconciliations({
      providers: [], limit: pending.size + 1, minimumAgeMs: 0, leaseMs: 60000,
    });
    check(claims.length === pending.size && new Set(claims.map(c => c.checkoutId)).size === claims.length &&
      claims.every(c => c.kind === "frozen" && pending.has(c.checkoutId) &&
        c.tenantId === pending.get(c.checkoutId).checkout.tenantId && guid(c.leaseOwner) &&
        c.leaseOwner !== previous.get(c.checkoutId)?.leaseOwner), "unexpected H claim");
    if (!pending.size) return results;
    let wait = 0;
    for (const claim of claims) {
      const { tenantId, checkoutId, leaseOwner } = claim;
      const { checkout, faults, consumer } = pending.get(checkoutId);
      const fault = faults[round];
      const expected = fault === null ? "confirmed" : fault === "extra" || fault === "amount" ? "review" : "retry";
      await withWorkerAuthority({ kind: "checkout", checkoutId }, async () => {
        const load = () => billing.getCheckoutSession(tenantId, checkoutId);
        const before = await load();
        check(before && same(before, { ...checkout, lastReconciledAt: before.lastReconciledAt }), "changed paid checkout");
        const old = previous.get(checkoutId);
        if (old) check(await billing.completeReconciliationAttempt(old, "REFERRAL_SYNC_UNCONFIRMED") === 0, "stale H lease accepted");
        const { service, verify } = consumer(fault);
        const status = await service.synchronizeCheckout(tenantId, checkoutId, leaseOwner);
        check(status === expected, "unexpected H reconciliation outcome");
        const ack = await verify();
        const eventId = status === "confirmed" ? ack.eventId : null;
        check(same(await load(), { ...before, refrefEventId: eventId }), "paid checkout or ACK mismatch");
        const error = status === "retry" ? "REFERRAL_SYNC_UNCONFIRMED" : status === "review" ? "PAYMENT_REVIEW_REQUIRED" : null;
        if (error) check(await billing.completeReconciliationAttempt(claim, error) > 0, "lost H lease");
        const { rows: [row] } = await pool.query(
          `SELECT last_reconcile_error_code AS error,
             ceil(extract(epoch FROM reconcile_next_at-clock_timestamp())*1000)::integer AS delay
           FROM app.billing_checkout_sessions WHERE tenant_id=$1 AND id=$2
             AND refref_event_id IS NOT DISTINCT FROM $3 AND reconcile_lease_owner IS NULL AND reconcile_lease_until IS NULL`,
          [tenantId, checkoutId, eventId]);
        check(row && row.error === error && (error ? Number.isSafeInteger(row.delay) : row.delay === null), "H lease not settled");
        if (status === "retry") {
          check(round + 1 < faults.length, "missing H reconciliation retry");
          previous.set(checkoutId, claim);
          wait = Math.max(wait, row.delay);
        } else {
          pending.delete(checkoutId);
          results.push({ status, eventId: ack.eventId, rewardIds: ack.rewardIds });
        }
      });
    }
    if (wait) await delay(wait + 1);
  }
}

// Runs under H's tsx + tsconfig. Use its services, SQL repository and actual
// saved paid receipts; never manufacture a payment or feed a webhook to H.
async function hono(f, revision) {
  const current = revision !== consumerPins.historical.H;
  process.env.POSTGRES_URL = f.postgresUrl;
  if (current) process.env.POSTGRES_WORKER_URL = f.postgresWorkerUrl;
  const runtime = name => import(`${hRoot}/packages/runtime/src/${name}.ts`);
  const { RefrefClient } = await runtime("referrals/refref-client");
  const { calculateReferralOffer, freezeReferralSnapshot, expectedReferralRewardMinor } = await runtime("referrals/pricing");
  const { PostgresBillingRepository } = await runtime("billing/repository");
  const { PostgresPaymentEventRepository } = await runtime("payment-events/repository");
  const { PaymentEventService } = await runtime("payment-events/service");
  const { OpenBaoClient } = await runtime("openbao/client");
  const { getSharedPool, getWorkerPool, closeAuthorityPools } = await runtime("db/pool");
  const { referralStatusForCheckout } = await import(`${hRoot}/packages/domain/src/billing.ts`);
  const { buildPartnerProgramUrl } = createRequire(import.meta.url)(`${consumers}/m/src/config/partnerProgram.ts`);
  const authority = current && await runtime("db/authority");
  const billing = new PostgresBillingRepository();
  const payments = new PostgresPaymentEventRepository();
  const bao = new OpenBaoClient({
    baseUrl: "http://127.0.0.1:8200", token: f.baoToken, requestTimeoutMs: 1000,
    fetchFn: (url, init) => fetch(url, { ...init, redirect: "error" }),
  });
  const jobs = [];
  const result = [];
  try {
    if (current) {
      await authority.assertDatabaseAuthority(getSharedPool(), "api");
      await authority.assertDatabaseAuthority(getWorkerPool(), "worker");
    }
    const kinds = ["payable", "buyerOnly", "historical", "noCode"];
    if (current) kinds.push("extra", "amount");
    for (const kind of kinds) {
      const fixture = f[kind];
      const { tenantId, checkoutId, productId, programId, secret } = fixture;
      check(guid(tenantId) && guid(checkoutId) && typeof secret === "string" && /^[a-z0-9_-]+$/.test(secret), "invalid H scope");
      const read = () => billing.getCheckoutSession(tenantId, checkoutId);
      const load = () => current ? authority.withWorkerAuthority({ kind: "checkout", checkoutId }, read) : read();
      const checkout = await load();
      check(checkout && checkout.id === checkoutId && checkout.tenantId === tenantId &&
        checkout.status === "completed" && checkout.paymentStatus === "paid" &&
        checkout.paidReceiptId && checkout.paidConfirmedAt && checkout.isFirstPaid && !checkout.refrefEventId, "need unconfirmed paid fixture");
      const snapshot = checkout.referralSnapshot;
      verifyPartnerLink(buildPartnerProgramUrl(app, programId), programId);
      let denied = false, calls = 0, fault;
      const config = {
        origin: gateway, productId, programId,
        apiKey: async signal => {
          calls++;
          const path = `kv/service-secrets/data/ai-backend-marketing-agent/referrals/${fault === "secret" ? "denied" : secret}`;
          try {
            const record = await bao.readSecret(path, signal);
            const key = record.data.apiKey;
            check(typeof key === "string" && key.length > 0 && key.length <= 4096, "invalid secret");
            return key;
          } catch (error) {
            denied = error.code === "OPENBAO_FORBIDDEN";
            throw error;
          }
        },
      };
      const client = new RefrefClient(config);
      if (kind === "noCode") {
        check(snapshot === null && referralStatusForCheckout(checkout) === "not_applicable", "unexpected referral");
        await expectCode(client.resolve(tenantId, "abc123", AbortSignal.abort()), "REFERRAL_UNAVAILABLE");
        // Current H must never claim a no-code checkout. Only the historical
        // service was called directly on completed orders without a lease.
        if (!current) await new PaymentEventService(payments, billing, client).synchronizeCheckout(tenantId, checkoutId);
        check(!calls && same(checkout, await load()), "no-code checkout changed or attempted referral");
        continue;
      }
      check(snapshot && snapshot.attribution.productId === productId && snapshot.attribution.programId === programId &&
        snapshot.pricing.planCode === checkout.planCode && snapshot.pricing.priceVersion === checkout.priceVersion &&
        snapshot.pricing.baseAmountMinor === checkout.baseAmountMinor &&
        snapshot.pricing.discountAmountMinor === checkout.discountAmountMinor, "saved scope mismatch");
      const { basis, rules } = snapshot.commission;
      check(kind === "buyerOnly" ? basis === null && !rules.length && snapshot.pricing.discountAmountMinor > 0 :
        basis === (kind === "historical" ? "base_amount" : "payable_amount") &&
        rules.some(rule => rule.config.reward.unit === "percent") && snapshot.pricing.discountAmountMinor > 0, "missing economics case");
      const code = snapshot.attribution.codeValue;
      if (kind === "payable") {
        // Negative control: isolated stock U, never a gateway key.
        let status;
        const stock = new RefrefClient({ ...config, origin: "http://127.0.0.1:3001/tracking", apiKey: async () => randomUUID() },
          async (url, init) => {
            const response = await fetch(url, init);
            status = response.status;
            return response;
          });
        await expectCode(stock.resolve(tenantId, code), "REFERRAL_UNAVAILABLE");
        check(status === 404, "missing U negative control");
      }
      if (kind !== "historical") {
        const resolution = await client.resolve(tenantId, code);
        const plan = { code: checkout.planCode, price: { version: checkout.priceVersion, amountMinor: checkout.baseAmountMinor, currency: checkout.currency } };
        const offer = calculateReferralOffer(tenantId, plan, resolution);
        check(same(freezeReferralSnapshot(offer, resolution, snapshot.acceptedAt), snapshot), "preview does not reproduce accepted terms");
      } else check(fixture.prior, "missing accepted P09 obligation");
      const saved = {
        productId, programId, timestamp: checkout.paidConfirmedAt,
        payload: { userId: tenantId, orderId: checkoutId, orderAmountMinor: checkout.amountMinor, currency: checkout.currency,
          customer: fixture.customer, referralSnapshot: snapshot },
      };
      const amounts = rules.map(r => expectedReferralRewardMinor(snapshot, r.config.reward));
      const probe = frozenBoundary(saved, amounts, kind === "historical" ? fixture.prior : undefined, admitted);
      function consumer(mode) {
        fault = mode;
        const before = probe.observed;
        const wire = fault ? probe : frozenBoundary(saved, amounts, { purchase: saved, ack: probe.receipt }, admitted);
        const observed = new RefrefClient(config, (url, init) => wire.send(url, init, fault));
        return {
          service: new PaymentEventService(payments, billing, observed),
          async verify() {
            if (fault === "secret") check(denied && !wire.observed, "secret denial not reached");
            else check(wire.observed === (fault ? before + 1 : 1), "fault window not reached");
            if (fault === "extra" || fault === "amount")
              await expectCode(observed.purchase(saved), "REFERRAL_ACK_INVALID");
            return wire.receipt;
          },
        };
      }
      if (current) {
        const faults = kind === "payable" ? ["secret", "lost", null] :
          kind === "extra" || kind === "amount" ? [kind] : ["lost", null];
        jobs.push({ checkout, faults, consumer });
      } else {
        const faults = kind === "payable" ? ["secret", "lost", "extra", "amount", null] : ["lost", null];
        for (const mode of faults) {
          const attempt = consumer(mode);
          await attempt.service.synchronizeCheckout(tenantId, checkoutId);
          const ack = await attempt.verify();
          check(same(await load(), mode ? checkout : { ...checkout, refrefEventId: ack.eventId }), "historical reconciliation failed");
          if (!mode) result.push({ status: "confirmed", eventId: ack.eventId, rewardIds: ack.rewardIds });
        }
      }
    }
    if (current) result.push(...await reconcileFrozen({
      billing, pool: getSharedPool(), withWorkerAuthority: authority.withWorkerAuthority,
    }, jobs));
  } finally {
    await Promise.all([getSharedPool().end(), current && closeAuthorityPools()]);
  }
  check(new Set(result.map(row => row.eventId)).size === (current ? 5 : 3), "cross-order receipt");
  return result;
}

// Replay only independently captured, already committed P05/P06 fixtures on
// the isolated API listener. The R billing gateway must NOT allow Offer paths.
export async function offerReplays(f, target) {
  check(target === admitted || local(target), "Offer target must be loopback");
  const origin = target === admitted ? "http://127.0.0.1:3001" : target;
  const receipts = [];
  const kinds = ["paid", "zero", "closedZero", "grant", "release"];
  const { credentials } = f;
  check(!Object.hasOwn(f, "key") && Array.isArray(credentials) && credentials.every(c =>
    exact(c, "projectId programId actions key") && typeof c.key === "string" && /^[!-~]+$/.test(c.key) &&
    Array.isArray(c.actions) && c.actions.length && new Set(c.actions).size === c.actions.length &&
    c.actions.every(a => a === "settle" || a === "release" || (a === "adjust" && c.actions.length === 1))) &&
    new Set(credentials.map(c => c.key)).size === credentials.length, "invalid Offer credentials");
  const commands = [];
  for (const kind of kinds) {
    const scenario = f[kind];
    const ack = verifyOffer(scenario);
    check((kind === "release" ? ack.state === "released" : ack.kind === (kind === "closedZero" ? "zero" : kind)) &&
      (ack.kind !== "zero" || Boolean(scenario.steps[0].response.accessGrant) === (kind === "closedZero")) &&
      (kind !== "paid" || scenario.steps.filter(s => s.action === "adjust").length === 2), "missing Offer scenario");
    for (const { action, request: input, response } of scenario.steps) {
      if (!["settle", "adjust", "grant", "release"].includes(action) || response.duplicate) continue;
      const permission = action === "grant" ? "settle" : action;
      const matches = credentials.filter(c => c.projectId === input.productId && c.programId === input.programId &&
        c.actions.includes(permission));
      check(matches.length === 1, "missing or ambiguous Offer credential");
      commands.push({ action, input, response, key: matches[0].key });
    }
  }
  for (const { action, input, response, key } of commands) {
    const result = await request(`${origin}/tracking/v1/offer/${action}`, { "x-api-key": key }, input);
    check(same(result, action === "release" ? response : { ...response, duplicate: true }), "Offer replay drift");
    receipts.push(result.adjustmentId ?? result.applicationId ?? result.reservationId);
  }
  return receipts;
}

const scenarios = { operator: "operatorIsNotAProvider", hono: "frozenConsumer", offer: "postGReplay" };

export function verifyFixture(profile, manifest, bytes, artifacts) {
  const fields = "profile revision fixtureSha256";
  check(typeof profile === "string" && Object.hasOwn(scenarios, profile) &&
    exact(manifest, profile === "hono" ? `${fields} mobileRevision sourceSha256` : fields) && manifest.profile === profile &&
    typeof manifest.revision === "string" && /^[0-9a-f]{40}$/.test(manifest.revision) &&
    manifest.fixtureSha256 === createHash("sha256").update(bytes).digest("hex"), "invalid P08 manifest");
  const data = JSON.parse(bytes.toString("utf8"));
  if (profile === "hono") {
    const pin = Object.values(consumerPins).find(p => p.H === manifest.revision);
    check(pin && pin.M === manifest.mobileRevision && pin.sourceSha256 === manifest.sourceSha256, "unreviewed H/M revision");
    const db = /^postgresql:\/\/([a-z0-9_]+):[A-Za-z0-9_-]+@127\.0\.0\.1:5432\/(refref_h_test_[a-f0-9]{32})$/;
    const api = typeof data.postgresUrl === "string" && db.exec(data.postgresUrl);
    const worker = typeof data.postgresWorkerUrl === "string" && db.exec(data.postgresWorkerUrl);
    check(api && (pin !== consumerPins.historical ?
      api[1] === "marketing_api" && worker?.[1] === "marketing_worker" && api[2] === worker[2] :
      !Object.hasOwn(data, "postgresWorkerUrl")), "isolated H database required");
    // P02 already verified every immutable file against these signed hashes.
    // Hash the reviewed H runtime/domain/shared trees, root package, lock and
    // tsconfig, and M's partner URL, screen and hook. Dependencies stay in P02.
    const source = createHash("sha256");
    for (const path of Object.keys(artifacts).filter(k => /^consumers\/[hm]\//.test(k) && !k.startsWith("consumers/h/node_modules/")).sort())
      source.update(`${path}\0${artifacts[path]}\n`);
    check(source.digest("hex") === pin.sourceSha256, "wrong H/M source");
  }
  return data;
}

// Both processes check the clean export, not the installed working tree.
function admit(profile) {
  check(typeof profile === "string" && Object.hasOwn(scenarios, profile) && process.env.REFREF_BRIDGE_VM === "isolated" &&
    process.execPath === node && !process.execArgv.length && !process.env.NODE_OPTIONS && !process.env.NODE_USE_ENV_PROXY &&
    !process.env.POSTGRES_URL && !process.env.POSTGRES_WORKER_URL && !process.env.DATABASE_URL, "explicit isolated P02 profile required");
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(line => line.split(" "))
    .filter(row => row[4] === source || row[4]?.startsWith(`${source}/`));
  check(mounts.some(row => row[4] === source) && mounts.every(row => row[5].split(",").includes("ro")) &&
    readFileSync(controller).equals(readFileSync(new URL(import.meta.url))), "read-only P08 source required");
  const admission = spawnSync(node, ["/opt/refref/scripts/supply.mjs"], { cwd: source, env, stdio: "ignore" });
  check(admission.status === 0, "P02 admission required");
  const manifest = JSON.parse(readFileSync(`${consumers}/p08-${profile}.json`, "utf8"));
  const fd = openSync(`/run/refref-test/bridge-${profile}.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.nlink === 1 && info.uid === process.geteuid() &&
      (info.mode & 0o7777) === 0o600 && info.size <= 8 * limit, "unsafe fixture file");
    const artifacts = profile === "hono" && JSON.parse(readFileSync("/admission/report.json", "utf8")).artifacts;
    return { manifest, data: verifyFixture(profile, manifest, readFileSync(fd), artifacts) };
  } finally {
    closeSync(fd);
  }
}

// Only the signed manifest crosses into H. The child independently reloads
// the protected fixture. Dependency diagnostics never reach the controller.
export async function runIsolated(profile) {
  try {
    const { manifest, data } = admit(profile);
    const { revision } = manifest;
    let result, sideEffects;
    if (profile === "hono") {
      const child = fork(controller, ["--h-client"], {
        execPath: node, execArgv: [], cwd: source, timeout: 240000, env: childEnv,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      child.once("message", receipts => { result = receipts; });
      child.send(manifest);
      const [status] = await once(child, "close");
      check(status === 0 && Array.isArray(result), "isolated H failed");
      const confirmed = result.filter(row => row.status === "confirmed");
      const reviews = result.filter(row => row.status === "review").length;
      check(confirmed.length === 3 && reviews === (revision === consumerPins.historical.H ? 0 : 2) &&
        result.length === confirmed.length + reviews, "unexpected H outcomes");
      sideEffects = { confirmations: confirmed.length, acknowledgedRewards: confirmed.reduce((n, item) => n + item.rewardIds.length, 0), reviews };
    } else if (profile === "operator") {
      result = await operatorIsNotAProvider(data, admitted);
      sideEffects = { distinctEvents: new Set([result.signup, result.purchase]).size, approvedRewards: 1 };
    } else {
      result = await offerReplays(data, admitted);
      sideEffects = { verifiedReplays: result.length };
    }
    const artifactDigest = createHash("sha256").update(JSON.stringify(profile === "hono" ? { manifest, result } : result)).digest("hex");
    return { revision, profile, scenario: scenarios[profile], status: "passed", sideEffects, artifactDigest };
  } catch {
    throw new Error("isolated P08 contract failed");
  }
}

if (import.meta.main) {
  try {
    check(process.argv.length === 3, "one profile required");
    if (process.argv[2] === "--h-client") {
      check(process.connected && process.send && process.cwd() === source && same({ ...process.env }, childEnv), "controller required");
      const [pin] = await once(process, "message");
      const { manifest, data } = admit("hono");
      check(same(pin, manifest), "changed H admission");
      process.chdir(hRoot);
      await import(`${hRoot}/node_modules/tsx/dist/loader.mjs`);
      process.send(await hono(data, manifest.revision));
    } else {
      console.log(JSON.stringify(await runIsolated(process.argv[2])));
    }
  } catch {
    console.error("P08 denied or failed; requires an admitted isolated fixture");
    process.exitCode = 1;
  }
}
