import { formatMinor } from "@refref/ui/lib/format";

export const tr = (ru: string, en: string) => navigator.language.toLowerCase().startsWith("ru") ? ru : en;

// Partner calculation v1 stores hundredths, not the native benefit exponent.
export const formatPartnerAmount = (minor: bigint, currency: string) => formatMinor(minor, currency, 2);

const utc = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium", timeStyle: "medium", timeZone: "UTC",
});
export const formatPartnerDate = (date: Date) => `${utc.format(date)} UTC`;
