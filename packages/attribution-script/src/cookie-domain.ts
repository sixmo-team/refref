// Native handles are raw URL-safe strings. Only classic decodes its value.
export function readCookie(name: string): string | undefined {
  const prefix = `${name}=`;
  for (const pair of document.cookie.split(";")) {
    const item = pair.trim();
    if (item.startsWith(prefix)) return item.slice(prefix.length) || undefined;
  }
}

// Only the current DNS host or an explicit parent, never a sibling, IP or TLD.
// The browser's cookie jar also enforces its public suffix list (e.g. co.uk).
export function allowedDomain(value: unknown, hostname: string): value is string {
  if (typeof value !== "string" || value.length > 254) return false;
  const domain = value.toLowerCase().replace(/^\./, "");
  return (
    (hostname === domain || hostname.endsWith(`.${domain}`)) &&
    domain.includes(".") && !/^\d+(?:\.\d+)*$/.test(domain) &&
    domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}
