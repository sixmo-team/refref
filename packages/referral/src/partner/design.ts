import { consoleContracts, partnerRewardConfig, type PartnerRewardConfig } from "@refref/api-contracts/apps/v1";
import { schema } from "@refref/coredb";
import { legacyWidgetConfigSchema, legacyWidgetDefaults, type LegacyWidgetConfig } from "@refref/types";
import { eq } from "drizzle-orm";
import type { Transaction } from "../service.js";
import { widgetAudience } from "../project-audience.js";

const symbols = { USD: "$", EUR: "€", GBP: "£", RUB: "₽" };

/** Generate once, from the selected template terms. The public share message
 * describes the buyer's discount only, never the referrer's commission. */
export function initialDesign(
  product: { name: string; logo: string | null; metadata: string | null },
  terms: PartnerRewardConfig | undefined,
  primaryColor?: string,
): LegacyWidgetConfig {
  const productName = product.name;
  const logo = consoleContracts["partner.update"].request.shape.widgetConfig.unwrap().shape.logoUrl;
  const audience = widgetAudience(product.metadata);
  const enabledPlatforms = { ...legacyWidgetDefaults.enabledPlatforms };
  if (audience === "consumer") {
    enabledPlatforms.instagram = true;
    enabledPlatforms.linkedin = false;
  } else if (audience === "professional" || audience === "tech") {
    enabledPlatforms.facebook = enabledPlatforms.whatsapp = false;
    enabledPlatforms.telegram = audience === "tech";
  }
  function amount(rate: PartnerRewardConfig["referrer"] | PartnerRewardConfig["referee"]) {
    if (!rate) return "";
    return rate.valueType === "percentage" ? `${rate.value}%` : `${symbols[rate.currency]}${rate.value}`;
  }
  const cash = amount(terms?.referrer);
  const saving = amount(terms?.referee);
  const both = cash && saving;
  return {
    ...legacyWidgetDefaults, productName, position: "bottom-right", enabledPlatforms,
    logoUrl: logo.safeParse(product.logo).data ?? "",
    icon: !terms || both ? "gift" : terms.referrer?.valueType === "fixed" ? "zap" : saving ? "heart" : "star",
    title: !terms ? "Invite your friends" : both ? "Share & Earn Together" : cash ? "Earn with every referral"
      : saving ? "Share exclusive savings" : "Refer & Earn",
    triggerText: !terms || both ? "Refer & Earn" : cash ? "Earn Rewards" : saving ? "Share Savings" : "Refer Friends",
    subtitle: both ? `Earn ${cash} per referral • Friends get ${saving} off`
      : cash ? `Earn ${cash} for every successful referral` : saving ? `Give your friends ${saving} off` : "Share your referral link with friends",
    shareMessage: !terms ? `Join me on ${productName}!` : saving ? `Get ${saving} off at ${productName}!` : `Check out ${productName}!`,
    ...(primaryColor && /^#[\da-f]{6}$/i.test(primaryColor) && { cssVariables: { "--widget-primary": primaryColor } }),
  };
}

const partial = legacyWidgetConfigSchema.partial();

// PostgreSQL jsonb sorts object keys. Only a permutation of the exact
// validated channels may affect their presentation order.
export function orderedChannels(design: LegacyWidgetConfig, order: unknown) {
  const flags = design.enabledPlatforms;
  if (!Array.isArray(order) || order.length !== Object.keys(flags).length ||
      !order.every(key => typeof key === "string" && Object.hasOwn(flags, key)) || new Set(order).size !== order.length)
    return design;
  const enabledPlatforms = Object.fromEntries(order.map((key: keyof typeof flags) => [key, flags[key]]));
  return { ...design, enabledPlatforms: enabledPlatforms as typeof flags };
}

/** Do not enable a missing or invalid widget. Only complete a recognized
 * historical design, or initialize one while saving a new shell. */
export async function programDesign(tx: Transaction, projectId: string, config: Record<string, unknown>, create = false) {
  const full = legacyWidgetConfigSchema.safeParse(config.widgetConfig).data;
  if (full) return orderedChannels(full, config.widgetChannelOrder);
  const saved = create ? {} : partial.safeParse(config.widgetConfig).data;
  if (!saved || (!create && !Object.keys(saved).some(key => key !== "referralLink"))) return null;
  const { name, logo, metadata } = schema.project;
  const [product] = await tx.select({ name, logo, metadata }).from(schema.project).where(eq(schema.project.id, projectId));
  const terms = partnerRewardConfig.safeParse(config.rewardConfig).data;
  const brand = config.brandConfig;
  const color = brand && typeof brand === "object" && "primaryColor" in brand ? brand.primaryColor : undefined;
  const defaults = initialDesign({ ...product!, name: saved.productName ?? product!.name }, terms,
    typeof color === "string" ? color : undefined);
  return orderedChannels({ ...defaults, ...saved, referralLink: "" }, config.widgetChannelOrder);
}
