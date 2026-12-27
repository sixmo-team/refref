import { describe, expect, it } from "vitest";
import { joinReferralRows, paidShare } from "./referral-rows";
import { participantOf, programOf, referralOf } from "./row-fixtures.test-utils";

describe("referral history", () => {
  it("backdatedPurchaseDoesNotLoseConversion: distinguishes confirmed zero, missing coverage and a paid group", () => {
    const referrer = participantOf("referrer-a", { name: "Grace" });
    const facts = {
      referrer, referee: participantOf("buyer", { kind: "group" }),
      known: true, purchaseCount: 101, rewards: [{
        referrer: true, voided: false, benefitKind: "cash" as const, typedBenefitSnapshot: null,
        amount: 2500n, currency: "USD", exponent: 2, count: 2,
      }],
      revenue: [{ currency: "USD", exponent: 2, amount: 9223372036854775809n }],
    };
    const at = new Date("2026-01-02T00:00:00Z");
    const buyer = referralOf("one", "buyer", at, { facts });
    const zero = { ...facts, revenue: [], rewards: [], purchaseCount: 0 };
    const rows = joinReferralRows([
      buyer, buyer,
      referralOf("two", "other", at, { facts: { ...zero, referee: participantOf("other") } }),
      referralOf("three", "unknown", at, { facts: { ...zero, known: false, referee: participantOf("unknown") } }),
      referralOf("four", "unresolved", at),
    ], [programOf("program-a", { name: "Friends" })]);
    expect(rows.map((row) => row.stage)).toEqual([
      "Purchased", "Signed up", "Signed up or later", "Signed up or later",
    ]);
    expect(rows[0]).toMatchObject({ programName: "Friends", referee: { kind: "group" }, revenue: facts.revenue });
    expect(rows.map(row => row.rewards)).toEqual([facts.rewards, [], [], []]);
    expect(paidShare(rows)).toEqual({ known: 2, paid: 1 });
  });
});
