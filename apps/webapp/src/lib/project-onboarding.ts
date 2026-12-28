import type { ConsoleRequest } from "@refref/api-contracts/apps/v1";
import { parseUrl } from "@refref/types";

type Answers = NonNullable<ConsoleRequest<"project.create">["onboarding"]>;

export const appTypes = {
  saas: "SaaS", ecommerce: "E-commerce", mobile_app: "Mobile app",
  marketplace: "Marketplace", content_platform: "Content platform", other: "Other",
} satisfies Record<Answers["appType"], string>;
export const goals = {
  referrals: "Customer referrals", affiliates: "Affiliate referrals",
} satisfies Record<Answers["useCase"][number], string>;
export const providers = {
  stripe: "Stripe", chargebee: "Chargebee", lemonsqueezy: "Lemon Squeezy", paddle: "Paddle", other: "Other",
} satisfies Record<Answers["paymentProvider"], string>;

// Only bare hosts get a scheme. Keep the original path and the optional
// nature of the field; a rejected value must never mean “clear this URL”.
export function projectWebsite(input: string) {
  const value = input.trim();
  if (!value) return "";
  const host = /^(?:[^\s/:@?#\\]+|\[[a-f\d:.]+\])(?::\d+)?(?:[/?#]|$)/i;
  const page = host.test(value) ? `https://${value}` : value;
  if (!/^https?:\/\/[^/?#\s]/.test(page) || page.includes("\\")) return null;
  const url = parseUrl(page);
  return !url || url.username || url.password ? null : page;
}

// Imported projects can have unrelated or pre-onboarding metadata. Never
// render raw metadata or treat a payment preference as a connection.
export function projectAnswers(metadata: string | null) {
  if (!metadata) return;
  let parsed: unknown;
  try { parsed = JSON.parse(metadata); } catch { return; }
  if (!parsed || typeof parsed !== "object" || !("refref" in parsed)) return;
  const answers = parsed.refref;
  if (!answers || typeof answers !== "object" || !("appType" in answers) ||
      !("useCase" in answers) || !("paymentProvider" in answers)) return;
  if (typeof answers.appType !== "string" || !Object.hasOwn(appTypes, answers.appType) ||
      typeof answers.useCase !== "string" || typeof answers.paymentProvider !== "string" ||
      !answers.paymentProvider.trim()) return;
  const selected: string[] = answers.useCase.split(",");
  if (!selected.every(key => Object.hasOwn(goals, key))) return;
  return {
    type: appTypes[answers.appType as keyof typeof appTypes],
    use: selected.map(key => goals[key as keyof typeof goals]).join(", "),
    provider: Object.hasOwn(providers, answers.paymentProvider)
      ? providers[answers.paymentProvider as keyof typeof providers] : answers.paymentProvider,
  };
}
