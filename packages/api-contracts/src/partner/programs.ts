import { legacyWidgetConfigSchema, partnerPercentPattern, partnerRewardPattern, validClassicVariable } from "@refref/types";
import { z } from "zod";
import { type AppsV1Contract, count, id, noInput, text } from "../apps/v1/common";
import { partnerCurrencySchema as currency } from "./checkout";
import { portalTermsSnapshot } from "./portal";

const positive = z.number().positive();
const fixed = positive.refine(value => partnerRewardPattern.test(String(value)), "Invalid fixed amount");
const validRate = ({ valueType, value }: { valueType: string; value: number }) =>
  (valueType === "fixed" ? partnerRewardPattern : partnerPercentPattern).test(String(value));
const rate = { currency, value: positive, valueType: z.enum(["percentage", "fixed"]) };
const cash = z.strictObject(rate).refine(validRate, "Invalid cash rate");
const discount = z.strictObject({ ...rate, minPurchaseAmount: fixed.optional(), validityDays: z.int().positive().max(100_000_000).optional() })
  .refine(validRate, "Invalid buyer discount");
const coupon = z.strictObject({ type: z.literal("discount"), amount: positive, unit: z.enum(["fixed", "percent"]),
  currency, minPurchaseAmount: fixed.optional(), validityDays: z.int().positive().max(100_000_000).optional() })
  .refine(v => validRate({ value: v.amount, valueType: v.unit }), "Invalid signup discount");
const basis = z.enum(["base_amount", "payable_amount"]);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const date = z.iso.datetime().refine(value => !/\.\d{4,}Z$/.test(value), "Use millisecond precision").nullable();
const period = z.strictObject({ startDate: date, endDate: date });
const name = z.string().trim().min(1).max(100);
const mode = z.enum(["classic", "frozen", "offer"]);
const change = { programId: id, revision: z.int().positive() };
const result = z.object({ ...change, version: z.int().positive(), status: text });
const brand = z.strictObject({ primaryColor: z.string().regex(/^#[0-9a-f]{6}$/i), landingPageUrl: z.url({ protocol: /^https?$/ }) });
// The legacy decoder narrows the seven channel flags with a transform. The
// wire must encode them too; keep the very same checked pre-transform schema.
const design = legacyWidgetConfigSchema.extend({ enabledPlatforms: legacyWidgetConfigSchema.shape.enabledPlatforms.in });
// Only widget init can issue a referral link. A blocked historical image is
// readable but a new image must at least be an HTTPS resource without userinfo.
const logo = z.union([z.literal(""), z.url({ protocol: /^https$/ }).refine(value => {
  const url = URL.parse(value);
  return !!url && !url.username && !url.password && !/[\\\s]/.test(value);
})]);
const designPatch = design.omit({ referralLink: true }).extend({ logoUrl: logo }).partial().strict().refine(value => !value.cssVariables ||
  Object.entries(value.cssVariables).every(([key, setting]) => validClassicVariable(key, setting)), "Unsupported style");
const publicRule = portalTermsSnapshot.shape.effectiveRules.element;
const rule = publicRule.extend({
  config: publicRule.shape.config.extend({ schemaVersion: z.number().optional() }),
  name: text, description: text.nullable(), origin: z.enum(["template", "custom", "unresolved"]), isActive: z.boolean().nullable(),
});
export const partnerRewardConfig = z.strictObject({
  firstPaidOnly: z.boolean().optional(),
  referrer: z.strictObject({ ...rate, type: z.literal("cash"), basis: basis.optional() }).refine(validRate).optional(),
  referee: z.strictObject({ ...discount.shape, type: z.literal("discount") }).refine(validRate).optional(),
});
export type PartnerRewardConfig = z.infer<typeof partnerRewardConfig>;

export const partnerProgramContracts = {
  "partner.catalog": {
    request: noInput,
    response: z.array(z.object({ id, name: text, templateId: text, mode, status: text, referrals: count })),
  },
  "partner.create": { request: z.strictObject({ name, templateId: z.enum(["single-sided", "double-sided"]) }), response: result },
  "partner.get": {
    request: z.strictObject({ programId: id }),
    response: result.extend({ name: text, templateId: text, mode,
      serverTracking: z.boolean(), period, currency: currency.nullable(), basis: basis.nullable(),
      termsFingerprint: hash, reviewFingerprint: hash, rewardConfig: partnerRewardConfig.nullable(),
      history: z.object({ installationComplete: z.boolean(),
        referralReward: z.object({ amount: z.number(), currency: z.string().regex(/^[A-Z]{3}$/).optional() }).nullable(),
      }).optional(),
      rules: z.array(rule), brandConfig: z.object(brand.shape).nullable(), widgetConfig: design.nullable() }),
  },
  "partner.update": { request: z.strictObject({ ...change, name: name.optional(), brandConfig: brand.optional(),
    widgetConfig: designPatch.optional() }), response: result },
  "partner.configure": { request: z.strictObject({ ...change,
    cash: cash.nullable().optional(), signupDiscount: coupon.nullable().optional(), discount: discount.nullable().optional(),
    serverTracking: z.boolean().optional(), firstPaidOnly: z.boolean().optional(),
    currency: currency.optional(), basis: basis.nullable().optional(),
    stackIds: z.array(id).optional(), excludedIds: z.array(id).optional(),
    startDate: date.optional(), endDate: date.optional(),
  }), response: result },
  "partner.approve": { request: z.strictObject({ ...change, version: z.int().positive(), termsFingerprint: hash,
    reviewFingerprint: hash, reviewedPeriod: period, startDate: date.optional(), endDate: date.optional(),
    currency, basis: basis.nullable(), calculationVersion: z.literal(1),
    edgeExamplesApproved: z.literal(true), ownershipPolicyVerified: z.literal(true),
  }), response: result },
  "partner.archive": { request: z.strictObject(change), response: result },
} satisfies Record<string, AppsV1Contract>;
