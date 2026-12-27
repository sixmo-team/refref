import { expect, it } from "vitest";
import type { PartnerRewardConfig } from "@refref/api-contracts/apps/v1";
import { initialDesign } from "../src/partner/design.js";
import { programHistory } from "../src/partner/program-history.js";

const product = { name: "Shop", logo: null, metadata: null };
const cash = { type: "cash", value: 10, valueType: "fixed", currency: "USD" } as const;
const discount = { type: "discount", value: 20, valueType: "percentage", currency: "USD" } as const;

it("distinguishes an original invitation without terms from an empty reward object", () => {
  expect(initialDesign(product, undefined, "#ff0000")).toMatchObject({
    title: "Invite your friends", logoUrl: "", icon: "gift", shareMessage: "Join me on Shop!", referralLink: "",
    cssVariables: { "--widget-primary": "#ff0000" },
  });
  expect(initialDesign(product, {})).toMatchObject({ title: "Refer & Earn", icon: "star", triggerText: "Refer Friends",
    subtitle: "Share your referral link with friends", shareMessage: "Check out Shop!" });
});

it.each<[PartnerRewardConfig, string, string, string, string]>([
  [{ referrer: cash, referee: discount }, "gift", "Refer & Earn", "Earn $10 per referral • Friends get 20% off", "Get 20% off at Shop!"],
  [{ referrer: { ...cash, value: 15 } }, "zap", "Earn Rewards", "Earn $15 for every successful referral", "Check out Shop!"],
  [{ referee: { ...discount, value: 25 } }, "heart", "Share Savings", "Give your friends 25% off", "Get 25% off at Shop!"],
  [{ referrer: { ...cash, value: 15, valueType: "percentage" }, referee: { ...discount, valueType: "fixed", value: 5 } },
    "gift", "Refer & Earn", "Earn 15% per referral • Friends get $5 off", "Get $5 off at Shop!"],
  [{ referrer: { ...cash, value: 15, currency: "EUR" } }, "zap", "Earn Rewards", "Earn €15 for every successful referral", "Check out Shop!"],
  [{ referrer: { ...cash, value: 20, currency: "GBP" } }, "zap", "Earn Rewards", "Earn £20 for every successful referral", "Check out Shop!"],
])("distinguishes the sender's reward and the buyer's promise: %s %s %s %s %s", (terms, icon, triggerText, subtitle, shareMessage) => {
  expect(initialDesign(product, terms)).toMatchObject({ icon, triggerText, subtitle, shareMessage });
});

it("reads the referral action only, without turning a signed historic amount into a live rate", () => {
  const reward = { amount: -15, currency: "USD", customLegacyField: "retained" };
  expect(programHistory({ actions: [{ actionId: "signup", reward: { amount: 2 } }, { actionId: "referral", reward }] }).reward)
    .toEqual(reward);
  expect(programHistory(null)).toEqual({ reward: null, notification: null, installationComplete: false });
});

it.each([[undefined, false], [null, false], [{}, false], ["pending", false], [{ completed: false }, false],
  [{ completed: "pending" }, false], [{ completed: true }, true]] as const)(
  "only literal true counts as a historical installation marker (%j)", (installation, expected) => {
    expect(programHistory({ notification: { installation } }).installationComplete).toBe(expected);
  });

it("preserves extensions and an empty notification object; never coerces an invalid mail switch", () => {
  const mail = { enabled: false, subject: "Thanks", template: "Welcome" };
  const notification = { welcomeEmail: mail, successEmail: mail, inApp: { progressUpdates: false, rewardNotifications: true },
    installation: { completed: true }, customLegacySetting: "retained" };
  expect(programHistory({ notification })).toMatchObject({ notification, installationComplete: true });
  expect(programHistory({ notification: {} }).notification).toEqual({});
  expect(programHistory({ notification: { welcomeEmail: { ...mail, enabled: "yes" } } }).notification).toBeNull();
});
