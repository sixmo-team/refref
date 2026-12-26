import assert from "node:assert/strict";
import { it } from "vitest";
import { templateChanges } from "../src/partner/programs.js";

const slot = { id: "loan", projectId: "live", templateId: "single-sided", revision: 3,
  mode: "classic", status: "active", serverTracking: false } as const;
const first = { revision: 3, cash: { valueType: "fixed", value: 17.5, currency: "RUB" } } as const;
const withCoupon = { ...first, signupDiscount: { type: "discount", amount: 12, unit: "percent", validityDays: 9 } } as const;
const tracking = { ...first, serverTracking: true, firstPaidOnly: false, currency: "RUB" } as const;
const fresh = templateChanges(slot, [], withCoupon);
const saved = fresh.create.map((rule, i) => ({ ...rule, id: `row${i}`, projectId: "live", programId: "loan" }));
const cashRow = saved[0]!;
const coupon = saved[1]!;
const again = { revision: 3 };
const custom = { ...cashRow, origin: "custom", id: "bonus" } as const;

it("does not infer an enabled coupon, alter historical custom rules or reset unchanged template IDs", () => {
  const one = templateChanges(slot, [], first);
  assert.deepEqual(one.create.map(rule => rule.type), ["referrer_purchase_reward"]);
  assert.deepEqual(fresh.create.map(rule => [rule.priority, rule.config.trigger.event, rule.config.reward.amount]),
    [[100, "purchase", 17.5], [90, "signup", 12]]);
  const prior = JSON.stringify(saved);
  assert.deepEqual(templateChanges(slot, saved, withCoupon), { retire: [], create: [] });
  assert.deepEqual(templateChanges(slot, [...saved, custom], first), { retire: [], create: [] });
  const change = templateChanges(slot, saved, { ...first, cash: { ...first.cash, valueType: "percentage", value: 0.000001 } });
  assert.deepEqual(change.retire, [cashRow.id]);
  assert.equal(change.create[0]?.config.reward.unit, "percent");
  assert.equal(change.create[0]?.config.reward.amount, 0.000001);
  assert.deepEqual(templateChanges(slot, saved, { ...again, signupDiscount: null }), { retire: [coupon.id], create: [] });
  assert.equal(JSON.stringify(saved), prior);
});

it("leaves disabled and explicitly customized rows alone; stacking new rules requires the exact reviewed IDs", () => {
  assert.deepEqual(templateChanges(slot, [{ ...cashRow, isActive: null }, custom], again), { retire: [], create: [] });
  for (const stackIds of [undefined, [], ["stale"], ["bonus", "bonus"]])
    assert.throws(() => templateChanges(slot, [custom], { ...first, stackIds }), /stack/);
  const next = templateChanges(slot, [custom], { ...first, stackIds: ["bonus"] });
  assert.deepEqual(next.retire, []);
  assert.equal(next.create[0]?.origin, "template");
  assert.deepEqual(templateChanges(slot, [custom], { ...again, cash: null }).retire, []);
  assert.throws(() => templateChanges(slot, [{ ...cashRow, origin: "unresolved" }], first), /reconciliation/);
  assert.throws(() => templateChanges(slot, [cashRow, { ...cashRow, id: "old" }], first), /reconciliation/);
});

it("requires a revision-bound exclusion set before converting signup and other non-checkout rewards", () => {
  const other = { ...coupon, id: "bonus", origin: "custom", type: "welcome_bonus" } as const;
  const active = [...saved, other, { ...other, id: "off", isActive: false }];
  for (const excludedIds of [undefined, [coupon.id], [coupon.id, "off"], [coupon.id, "bonus", "bonus"]])
    assert.throws(() => templateChanges(slot, active, { ...tracking, excludedIds }), /exclusions/);
  const excludedIds = ["bonus", coupon.id];
  assert.deepEqual(templateChanges(slot, active, { ...tracking, excludedIds }).retire.sort(), [...excludedIds].sort());
  assert.throws(() => templateChanges(slot, active, { ...tracking, excludedIds, revision: 2 }), /revision/);
  assert.throws(() => templateChanges(slot, [cashRow], { ...tracking, signupDiscount: withCoupon.signupDiscount }), /classic/);
  assert.throws(() => templateChanges(slot, saved, { ...again, excludedIds }), /exclusions/);
});

it("never converts incompatible cash, conceals unexecutable qualifiers or silently reverts server tracking", () => {
  const config = custom.config;
  for (const patch of [{ currency: "EUR" }, { minPurchaseAmount: 1 }, { validityDays: 1 }, { unit: "percentage" }])
    assert.throws(() => templateChanges(slot, [cashRow, { ...custom,
      config: { ...config, reward: { ...config.reward, ...patch } } }], tracking), /commission/);
  assert.throws(() => templateChanges(slot, [cashRow, custom], { ...tracking, firstPaidOnly: true }), /commission/);
  assert.throws(() => templateChanges({ ...slot, serverTracking: true }, [], first), /server/);
  assert.throws(() => templateChanges({ ...slot, mode: "frozen" }, [], first), /server/);
  assert.throws(() => templateChanges({ ...slot, templateId: "double-sided" }, [], first), /server/);
  assert.throws(() => templateChanges(slot, [], { ...first, firstPaidOnly: true }), /server/);
  assert.throws(() => templateChanges({ ...slot, templateId: "affiliate" }, [], first), /template/);
  assert.throws(() => templateChanges({ ...slot, status: "archived" }, [], first), /archived/);
  assert.throws(() => templateChanges(slot, [{ ...cashRow, projectId: "sandbox" }], first), /scope/);
  for (const value of [0, -1, 0.005, 100000000])
    assert.throws(() => templateChanges(slot, [], { ...first, cash: { ...first.cash, value } }), /amount/);
});
