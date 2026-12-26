import assert from "node:assert/strict";
import test from "node:test";
import { canReserve, checkProof, endsAt, eligibleAt } from "../packages/referral/src/partner/offer-policy.ts";

const period = "2028-01-31T12:30:45.123Z";
const terms = { validFrom: period, validUntil: "2028-02-01T00:00:00Z", eligiblePlans: ["p1"] };
const quote = { planVersion: "p1", applyAt: period, periodStart: period };
test("allow only approved plans in the half-open applicability window", () => {
  assert.equal(eligibleAt(terms, quote, Date.parse(period)), true);
  for (const change of [{ planVersion: "p2" }, { applyAt: terms.validUntil }, { periodStart: terms.validUntil }])
    assert.equal(eligibleAt(terms, { ...quote, ...change }, Date.parse(period)), false);
  assert.equal(eligibleAt(terms, quote, Date.parse(terms.validUntil)), false);
});
test("history without a code, an open first purchase and code reuse are independent vetoes", () => {
  for (const paidHistory of ["none", "unknown", "paid"]) {
    const state = { used: false, paid: false, pending: false, pendingFirst: false };
    assert.equal(canReserve(true, paidHistory, state), paidHistory === "none");
    assert.equal(canReserve(false, paidHistory, state), true);
    for (const field of Object.keys(state)) {
      const changed = { ...state, [field]: true };
      assert.equal(canReserve(true, paidHistory, changed), false);
      assert.equal(canReserve(false, paidHistory, changed), field === "paid" || field === "pending");
    }
  }
});
test("a lost response can be replayed, never retargeted or applied after release", () => {
  const fact = { invoiceId: "invoice", amount: "510" };
  assert.equal(checkProof("reserved", "bind", null, fact), "apply");
  assert.equal(checkProof("bound", "bind", fact, { amount: "510", invoiceId: "invoice" }), "replay");
  assert.equal(checkProof("consumed", "bind", fact, fact), "replay");
  assert.equal(checkProof("bound", "bind", fact, { ...fact, amount: "511" }), "conflict");
  assert.equal(checkProof("bound", "settle", null, fact), "apply");
  assert.equal(checkProof("reserved", "grant", null, fact), "apply");
  assert.equal(checkProof("reserved", "settle", null, fact), "conflict");
  assert.equal(checkProof("bound", "grant", null, fact), "conflict");
  assert.equal(checkProof("released", "release", fact, fact), "replay");
  for (const action of ["settle", "grant", "bind"]) assert.equal(checkProof("released", action, null, fact), "conflict");
  assert.equal(checkProof("consumed", "release", null, fact), "conflict");
  assert.equal(checkProof("consumed", "settle", fact, { ...fact, invoiceId: "other" }), "conflict");
});
test("benefit term follows the agreed UTC calendar, not a coupon expiry or a JS month overflow", () => {
  assert.equal(endsAt(period, "P1M"), "2028-02-29T12:30:45.123Z");
  assert.equal(endsAt(endsAt(period, "P1M"), "P1Y"), "2029-02-28T12:30:45.123Z");
  assert.equal(endsAt(period, "P30D"), "2028-03-01T12:30:45.123Z");
  for (const term of ["", "P0D", "P-1M", "trial", "P3W", "P300000Y"]) assert.equal(endsAt(period, term), undefined);
});

