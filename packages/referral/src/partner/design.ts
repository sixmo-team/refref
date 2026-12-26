import type { PartnerRewardConfig } from "@refref/api-contracts/apps/v1";
import { legacyWidgetDefaults, type LegacyWidgetConfig } from "@refref/types";

const symbols = { USD: "$", EUR: "€", GBP: "£", RUB: "₽" };

/** Generate once, from the selected template terms. The public share message
 * describes the buyer's discount only, never the referrer's commission. */
export function initialDesign(productName: string, terms: PartnerRewardConfig, primaryColor?: string): LegacyWidgetConfig {
  function amount(rate: PartnerRewardConfig["referrer"] | PartnerRewardConfig["referee"]) {
    if (!rate) return "";
    return rate.valueType === "percentage" ? `${rate.value}%` : `${symbols[rate.currency]}${rate.value}`;
  }
  const cash = amount(terms.referrer);
  const saving = amount(terms.referee);
  const both = cash && saving;
  return {
    ...legacyWidgetDefaults, productName, position: "bottom-right",
    icon: both ? "gift" : terms.referrer?.valueType === "fixed" ? "zap" : saving ? "heart" : "star",
    title: both ? "Share & Earn Together" : cash ? "Earn with every referral" : saving ? "Share exclusive savings" : "Refer & Earn",
    triggerText: both ? "Refer & Earn" : cash ? "Earn Rewards" : saving ? "Share Savings" : "Refer Friends",
    subtitle: both ? `Earn ${cash} per referral • Friends get ${saving} off`
      : cash ? `Earn ${cash} for every successful referral` : saving ? `Give your friends ${saving} off` : "Share your referral link with friends",
    shareMessage: saving ? `Get ${saving} off at ${productName}!` : `Check out ${productName}!`,
    ...(primaryColor && { cssVariables: { "--widget-primary": primaryColor } }),
  };
}
