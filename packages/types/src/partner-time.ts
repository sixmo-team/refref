/** Validated UTC instants. F snapshots can carry more digits than either
 * JavaScript Dates (3) or PostgreSQL timestamps (6). Compare whole seconds
 * first, then compare the original fractions, including at a validity limit. */
export function utcNotAfter(left: string, right: string, extraDays = 0) {
  const delta = Math.floor(Date.parse(left) / 1000) - Math.floor(Date.parse(right) / 1000);
  const limit = extraDays * 86_400;
  if (delta !== limit) return delta < limit;
  const a = left.split(".")[1]?.slice(0, -1) ?? "";
  const b = right.split(".")[1]?.slice(0, -1) ?? "";
  return a.padEnd(b.length, "0") <= b.padEnd(a.length, "0");
}
