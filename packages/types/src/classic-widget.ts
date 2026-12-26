import { z } from "zod";
import { widgetColorSchema } from "./widget-config";

const channels = {
  facebook: true,
  twitter: true,
  linkedin: true,
  whatsapp: true,
  email: true,
  instagram: false,
  telegram: false,
};

// A Zod object (or exhaustive enum record) enumerates keys in schema order.
// Classic renders the checked flags in the order sent by the merchant.
const enabledPlatforms = z.record(z.string(), z.boolean()).refine(
  (flags) => Object.keys(flags).length === Object.keys(channels).length &&
    Object.keys(channels).every((key) => Object.hasOwn(flags, key)),
  "Expected all seven classic channel flags",
).transform((flags) => flags as typeof channels);

/** The stored B/F design. Rendering policy is separate: historical CSS and
 * blocked image addresses must survive a round trip through the editor. */
export const legacyWidgetConfigSchema = z.object({
  position: z.enum(["bottom-right", "bottom-left", "top-right", "top-left"]),
  triggerText: z.string(),
  icon: z.enum(["gift", "heart", "star", "zap"]),
  title: z.string(),
  subtitle: z.string(),
  logoUrl: z.string(),
  cssVariables: z.record(z.string(), z.string()).optional(),
  shareMessage: z.string(),
  enabledPlatforms,
  referralLink: z.string(),
  productName: z.string(),
});
export type LegacyWidgetConfig = z.infer<typeof legacyWidgetConfigSchema>;

export const legacyWidgetDefaults: LegacyWidgetConfig = {
  position: "bottom-left",
  triggerText: "Refer & Earn",
  icon: "gift",
  title: "Invite your friends",
  subtitle: "Share your referral link and earn rewards when your friends join!",
  logoUrl: "",
  shareMessage: "Join me on {productName} and get a reward!",
  enabledPlatforms: channels,
  referralLink: "",
  productName: "YourSaaS",
};

const colorKey = /^--(?:background|foreground|(?:card|popover|primary|secondary|muted|accent|destructive)(?:-foreground)?|widget-primary|border|input|ring|chart-[1-5]|sidebar(?:-foreground|-primary(?:-foreground)?|-accent(?:-foreground)?|-border|-ring)?|shadow-color)$/;
const dimension = /^(-?(?:\d{1,4}(?:\.\d{1,6})?|\.\d{1,6}))(px|rem|em)$/;
const family = /^[\p{L}_-][\p{L}\p{N} _-]*$/u;

function validColor(value: string) {
  if (!widgetColorSchema.safeParse(value).success) return false;
  if (typeof CSS !== "undefined" && CSS.supports) return CSS.supports("color", value);
  // No browser parser on the server. Reject malformed hex and non-numeric
  // function bodies there too; renderers always check browser support.
  return /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value) ||
    /^[a-z]+\(\s*[-+.\d%]+(?:[, ]+[-+.\d%]+){2}(?:\s*[,/]\s*[-+.\d%]+)?\s*\)$/i.test(value);
}

/** Only named F tokens, never a CSS rule, URL, escape or nested function. */
export function validClassicVariable(name: string, value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 256 ||
      /[;{}@\\!\x00-\x1f]|\/\*|(?:var|url)\s*\(/i.test(value)) return false;
  if (colorKey.test(name)) return validColor(value);
  if (name === "--shadow-opacity") return /^(?:0|1(?:\.0+)?|0?\.\d+)$/.test(value);
  if (/^--(?:radius|spacing|tracking-normal|shadow-(?:x|y|blur|spread))$/.test(name)) {
    const match = dimension.exec(value);
    return !!match && (Number(match[1]) >= 0 || /^--(?:tracking-normal|shadow-(?:x|y|spread))$/.test(name));
  }
  if (/^--font-(?:sans|mono|serif)$/.test(name)) {
    return value.split(",").every((part) => {
      const token = part.trim();
      const unquoted = /^(["'])(.*)\1$/.exec(token)?.[2] ?? token;
      return family.test(unquoted) && !/^(?:inherit|unset|initial|revert(?:-layer)?)$/i.test(unquoted);
    });
  }
  if (!/^--shadow(?:-2xs|-xs|-sm|-md|-lg|-xl|-2xl)?$/.test(name)) return false;
  const layers = value.split(/,\s*(?=-?(?:\d+\.?\d*|\.\d+)(?:px|rem|em)\s)/);
  return layers.length <= 2 && layers.every((layer) => {
    const parts = layer.trim().split(/\s+/);
    return parts.length >= 5 && parts.slice(0, 4).every((part) => dimension.test(part)) &&
      !parts[2]!.startsWith("-") && validColor(parts.slice(4).join(" "));
  });
}
