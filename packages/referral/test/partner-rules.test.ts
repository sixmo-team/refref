import assert from "node:assert/strict";
import { it } from "vitest";
import { evaluateClassicRules, snapshotClassicRules, type ClassicRuleInput } from "../src/partner/rules.js";

const purchase = {
  projectId: "shop", programId: "single", participantId: "buyer", referrerId: "owner",
  profile: "partner", transport: "api", receivedAt: new Date("2026-02-01T10:00:00Z"),
  policy: { projectId: "shop", customDefinitionIds: ["trial-id"] },
  definition: { id: "purchase-id", type: "purchase", name: "Paid" },
  metadata: { schemaVersion: 1, orderId: "order", orderAmount: 200, customData: { currency: "RUB" } },
  program: { id: "single", projectId: "shop", revision: 3, mode: "classic", status: "active",
    templateId: "single-sided", serverTracking: false, config: null, startDate: null, endDate: null },
} satisfies Omit<ClassicRuleInput, "rules">;
const signup = { ...purchase, metadata: { schemaVersion: 1 },
  definition: { id: "signup-id", type: "signup", name: "Joined" } };
const cash = {
  projectId: "shop", programId: "single", id: "cash", type: "referrer_purchase_reward",
  origin: "template", priority: 100, isActive: true,
  config: { schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer",
    reward: { type: "cash", amount: 10, unit: "fixed", currency: "EUR" } },
} as const;
const discount = {
  ...cash, id: "discount", type: "referee_signup_discount", priority: 90,
  config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee",
    reward: { type: "discount", amount: 10, unit: "percent", minPurchaseAmount: 75, validityDays: 7 } },
} as const;
const bonus = {
  ...cash, id: "welcome", origin: "custom", type: "welcome_bonus",
  config: { ...discount.config, reward: { type: "cash", amount: 5, currency: "JPY" } },
} as const;

it("stacks explicit Single sides and independent rules by descending priority then ID, never by type", () => {
  const custom = { ...cash, id: "extra", origin: "custom", config: { ...cash.config,
    reward: { ...cash.config.reward, unit: "percent" } } } as const;
  const rules = [custom, discount, bonus, cash];
  const rows = evaluateClassicRules(snapshotClassicRules({ ...purchase, rules }));
  assert.deepEqual(rows.map(r => [r.ruleId, r.participantId, r.amountMinor, r.currency, r.initialStatus]), [
    ["cash", "owner", 1000n, "EUR", "pending_disbursal"],
    ["extra", "owner", 2000n, "EUR", "pending_disbursal"],
  ]);
  const joined = evaluateClassicRules(snapshotClassicRules({ ...signup, rules }));
  assert.deepEqual(joined.map(r => [r.ruleId, r.participantId, r.amountMinor, r.currency, r.initialStatus]), [
    ["welcome", "buyer", 500n, "USD", "pending_disbursal"],
    ["discount", "buyer", 0n, "USD", "approved"],
  ]);
  assert.deepEqual(joined[1]!.metadata, { schemaVersion: 1, notes: "Generated from Joined event" });
  assert.deepEqual(evaluateClassicRules(snapshotClassicRules({ ...signup, rules: [cash] })), []);
  assert.deepEqual(evaluateClassicRules(snapshotClassicRules({ ...signup, profile: "direct",
    programId: null, program: null, rules: [] })), []);
});

it("records distinct skip reasons and only withholds the side missing its recipient", () => {
  const snapshot = snapshotClassicRules({ ...purchase, referrerId: null, rules: [
    cash, discount, { ...cash, id: "off", isActive: false }, { ...cash, id: "legacy", isActive: null },
    { ...cash, id: "draft", config: { ...cash.config, conditions: { firstPaidOnly: true } } },
    { ...bonus, config: { ...bonus.config, trigger: cash.config.trigger } },
  ] });
  assert.deepEqual(Object.fromEntries(snapshot.rules.map(r => [r.ruleId, r.skipReason])), {
    cash: "missing_referrer", discount: "event_mismatch", off: "inactive", legacy: "inactive",
    draft: "first_paid_only", welcome: null,
  });
  assert.deepEqual(evaluateClassicRules(snapshot).map(r => r.participantId), ["buyer"]);
  const absent = snapshotClassicRules({ ...purchase, participantId: null, rules: [cash,
    { ...bonus, config: { ...bonus.config, trigger: cash.config.trigger } }] });
  assert.equal(absent.rules.find(r => r.ruleId === "welcome")!.skipReason, "missing_referee");
  assert.deepEqual(evaluateClassicRules(absent).map(r => r.participantId), ["owner"]);
});

it("pins web coupons, amounts and recipients at intake, including missing and zero percent bases", () => {
  const rule = { ...discount, config: { ...discount.config, trigger: cash.config.trigger,
    reward: { ...discount.config.reward, amount: 10 } } };
  const input = { ...purchase, transport: "web", rules: [rule],
    metadata: { schemaVersion: 1, source: "api", orderId: "order", orderAmount: 0 } } as const;
  const saved = snapshotClassicRules(input);
  const [web] = evaluateClassicRules(saved);
  assert.equal(web!.amountMinor, 1000n);
  assert.match(web!.metadata.couponCode!, /^REF-[A-Z0-9]{6}$/);
  assert.equal(web!.metadata.validUntil, "2026-03-03T10:00:00.000Z");
  assert.equal(web!.metadata.minPurchaseAmount, 50);
  assert.equal(evaluateClassicRules(snapshotClassicRules({ ...input,
    metadata: { schemaVersion: 1, orderId: "order" } }))[0]!.amountMinor, 1000n);
  for (const transport of ["api", "web"] as const) {
    const [paid] = evaluateClassicRules(snapshotClassicRules({ ...purchase, transport, rules: [rule] }));
    assert.equal(paid!.amountMinor, 2000n);
    assert.equal("couponCode" in paid!.metadata, transport === "web");
  }
  const fixed = { ...rule, config: { ...rule.config, reward: { ...rule.config.reward, unit: "fixed" } } };
  const [flat] = evaluateClassicRules(snapshotClassicRules({ ...input, rules: [fixed] }));
  assert.ok(flat!.metadata.couponCode);
  assert.equal("minPurchaseAmount" in flat!.metadata, false);
  rule.config.reward.amount = 99;
  assert.equal(saved.revision, 3);
  assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.rules) && Object.isFrozen(saved.rules[0]));
  const restored = JSON.parse(JSON.stringify(saved));
  assert.deepEqual(restored, saved);
  assert.deepEqual(evaluateClassicRules(restored), [web]);
});

it("admits only exact, project-granted custom definitions on web, never from a matching rule alone", () => {
  const trial = { ...signup, transport: "web", definition: { id: "trial-id", type: "Trial", name: "Trial" },
    rules: [{ ...bonus, config: { ...bonus.config, trigger: { event: "Trial" } } }] } as const;
  assert.equal(evaluateClassicRules(snapshotClassicRules(trial))[0]!.amountMinor, 500n);
  assert.deepEqual(evaluateClassicRules(snapshotClassicRules({ ...trial,
    definition: { ...trial.definition, type: "trial" } })), []);
  for (const input of [{ ...trial, transport: "api" }, { ...trial, transport: "unknown" },
    { ...trial, definition: { ...trial.definition, id: "foreign" } },
    { ...trial, policy: { ...trial.policy, projectId: "elsewhere" } }, { ...trial, profile: "direct" },
    { ...trial, metadata: { schemaVersion: 2 } }, { ...trial, metadata: { schemaVersion: 1, orderAmountMinor: 5 } },
    { ...trial, metadata: { schemaVersion: 1, referralSnapshot: {} } }] as const)
    assert.throws(() => snapshotClassicRules(input));
});

it("rejects invalid facts, scopes and modes before choosing any new award", () => {
  const base = { ...purchase, rules: [cash] };
  for (const metadata of [{ schemaVersion: 1, orderId: "x" }, { schemaVersion: 1, orderAmount: 10 },
    { ...purchase.metadata, orderAmount: 0 }, { ...purchase.metadata, orderAmount: NaN }])
    assert.throws(() => snapshotClassicRules({ ...base, metadata }));
  assert.throws(() => snapshotClassicRules({ ...base, transport: "web", metadata: null }));
  assert.throws(() => snapshotClassicRules({ ...signup, participantId: null, rules: [bonus] }));
  assert.throws(() => snapshotClassicRules({ ...base, participantId: "owner" }));
  for (const program of [{ ...purchase.program, id: "other" }, { ...purchase.program, projectId: "other" },
    { ...purchase.program, mode: "frozen" }, { ...purchase.program, mode: "offer" },
    { ...purchase.program, status: "archived" }, { ...purchase.program, serverTracking: true },
    { ...purchase.program, config: { rewardConfig: { firstPaidOnly: true } } },
    { ...purchase.program, templateId: "double-sided", config: { rewardConfig: {} } },
    { ...purchase.program, endDate: new Date(purchase.receivedAt.getTime() - 1) }] as const)
    assert.throws(() => snapshotClassicRules({ ...base, program }));
  const atEnd = { ...purchase.program, endDate: purchase.receivedAt };
  assert.equal(evaluateClassicRules(snapshotClassicRules({ ...base, program: atEnd }))[0]!.amountMinor, 1000n);
});

it("refuses ambiguous or malformed active money rather than silently paying it as fixed", () => {
  for (const rule of [{ ...cash, projectId: "other" }, { ...cash, programId: "other" },
    { ...cash, origin: "unresolved" }, { ...cash, config: { ...cash.config, conditions: { firstPaidOnly: "false" } } },
    ...[{ unit: "percentage" }, { amount: "10" }, { amount: Infinity }, { type: "credit" }].map(patch =>
      ({ ...cash, config: { ...cash.config, reward: { ...cash.config.reward, ...patch } } }))] as const)
    assert.throws(() => snapshotClassicRules({ ...purchase, rules: [rule] }));
  assert.throws(() => snapshotClassicRules({ ...purchase, rules: [cash, cash] }));
});

it("refuses incomplete or inconsistent saved decisions instead of silently issuing a partial batch", () => {
  const snapshot = snapshotClassicRules({ ...purchase, rules: [cash, discount] });
  for (const change of [{ revision: null }, { orderAmount: undefined }, { referrerId: "other" },
    { rules: [{ ...snapshot.rules[0], skipReason: undefined }] },
    { rules: [{ ...snapshot.rules[0], config: undefined }] },
    { rules: [{ ...snapshot.rules[0], metadata: undefined }] },
    { rules: [snapshot.rules[0], snapshot.rules[0]] }]) {
    const stored = JSON.parse(JSON.stringify({ ...snapshot, ...change }));
    assert.throws(() => evaluateClassicRules(stored));
  }
});

it("rechecks API monetary facts on replay before issuing a mixed fixed and percent batch", () => {
  const rate = { ...cash, id: "rate", config: { ...cash.config, reward: { ...cash.config.reward, unit: "percent" } } };
  const saved = snapshotClassicRules({ ...purchase, rules: [cash, rate] });
  for (const orderAmount of [null, 0, -0.01]) {
    const stored = JSON.parse(JSON.stringify({ ...saved, orderAmount }));
    assert.throws(() => evaluateClassicRules(stored), /Unproven classic snapshot/);
  }
  for (const patch of [{ unit: "percentage" }, { type: "credit" }, { amount: "10" }, { validityDays: 0 }]) {
    const stored = JSON.parse(JSON.stringify(saved));
    Object.assign(stored.rules[1].config.reward, patch);
    assert.throws(() => evaluateClassicRules(stored), /Invalid classic reward/);
  }
  assert.deepEqual(evaluateClassicRules(JSON.parse(JSON.stringify(saved))).map(row => row.amountMinor), [1000n, 2000n]);
});
it("rounds only once on signed major inputs, retaining zero; overflow rejects the entire accepted set", () => {
  const reward = (amount: number, unit?: string) => ({ ...cash, id: "second", config: { ...cash.config,
    reward: { type: "cash", amount, unit } } });
  for (const [amount, unit, orderAmount, want] of [[-0.005, undefined, 1, -1n], [1.005, "fixed", 1, 101n],
    [50, "percent", 0.025, 1n], [-50, "percent", 0.03, -2n], [1e-7, "percent", 5e6, 1n],
    [1e-7, "fixed", 1, 0n], [99_999_999.99, "fixed", 1, 9_999_999_999n]] as const) {
    const saved = snapshotClassicRules({ ...purchase, metadata: { ...purchase.metadata, orderAmount },
      rules: [reward(amount, unit)] });
    assert.equal(evaluateClassicRules(saved)[0]!.amountMinor, want);
  }
  for (const amount of [-100_000_000, 100_000_000]) {
    const accepted = snapshotClassicRules({ ...purchase, rules: [cash, reward(amount)] });
    assert.throws(() => evaluateClassicRules(accepted), RangeError);
  }
});
