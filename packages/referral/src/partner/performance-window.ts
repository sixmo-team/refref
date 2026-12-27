const day = 86_400_000;

function midnight(date: string) {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

export function performanceWindow({ days, startDate, endDate }: {
  days?: number; startDate?: string; endDate?: string;
}, now: number) {
  if (startDate !== undefined || endDate !== undefined) {
    if (days !== undefined || !startDate || !endDate) return null;
    const start = midnight(startDate), end = midnight(endDate) + day;
    return end > start && end - start <= 365 * day ? { start, end } : null;
  }
  const length = days ?? 30;
  if (!Number.isInteger(length) || length < 1 || length > 365) return null;
  const end = (Math.floor(now / day) + 1) * day;
  return { start: end - length * day, end };
}

export const changePercent = (recent: number, previous: number) => previous ? 100 * (recent - previous) / previous : 0;
