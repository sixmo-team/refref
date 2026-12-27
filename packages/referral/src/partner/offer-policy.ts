import { isDeepStrictEqual } from "node:util";

export function eligibleAt(
  terms: { validFrom: string | null; validUntil: string | null; eligiblePlans: string[] | null },
  quote: { applyAt: string; planVersion: string; periodStart: string }, now: number,
) {
  const start = terms.validFrom === null ? -Infinity : Date.parse(terms.validFrom);
  const end = terms.validUntil === null ? Infinity : Date.parse(terms.validUntil);
  return (!terms.eligiblePlans || terms.eligiblePlans.includes(quote.planVersion)) &&
    [now, Date.parse(quote.applyAt), Date.parse(quote.periodStart)].every(time => start <= time && time < end);
}

/** An all-channel first payment is stronger than one application per code. */
export function canReserve(firstOnly: boolean, paidHistory: "none" | "paid" | "unknown",
  facts: { used: boolean; paid: boolean; pending: boolean; pendingFirst: boolean }) {
  return !facts.used && !facts.pendingFirst && (!firstOnly || (paidHistory === "none" && !facts.paid && !facts.pending));
}

export function checkProof(phase: "reserved" | "bound" | "consumed" | "released",
  action: "bind" | "release" | "settle" | "grant", saved: unknown, submitted: unknown) {
  if (saved != null) return isDeepStrictEqual(saved, submitted) ? "replay" : "conflict";
  if (phase === "reserved" && action !== "settle") return "apply";
  if (phase === "bound" && (action === "settle" || action === "release")) return "apply";
  return "conflict";
}

/** Single-unit ISO calendar terms. Clamp month ends in UTC, including leap years. */
export function endsAt(start: string, term: string) {
  const match = /^P([1-9]\d{0,3})([DMY])$/.exec(term);
  if (!match) return;
  const date = new Date(start);
  const n = Number(match[1]);
  if (match[2] === "D") date.setUTCDate(date.getUTCDate() + n);
  else {
    const day = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + n * (match[2] === "Y" ? 12 : 1), 1);
    const last = new Date(date);
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    date.setUTCDate(Math.min(day, last.getUTCDate()));
  }
  return date.getUTCFullYear() <= 9999 ? date.toISOString() : undefined;
}
