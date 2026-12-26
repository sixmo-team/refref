import { CODE_KEY, MAX_AGE } from "./constants.js";
import type { CookieOptions } from "./types.js";

// Only the current DNS host or an explicit parent, never a sibling, IP or TLD.
// The browser's cookie jar also enforces its public suffix list (e.g. co.uk).
function allowedDomain(value: unknown, hostname: string): value is string {
  if (typeof value !== "string" || value.length > 254) return false;
  const domain = value.toLowerCase().replace(/^\./, "");
  return (
    (hostname === domain || hostname.endsWith(`.${domain}`)) &&
    domain.includes(".") && !/^\d+(?:\.\d+)*$/.test(domain) &&
    domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

export class CookieManager {
  private readonly scope: string;
  private readonly expiry: string;
  private readonly lifetime: number;
  private readonly expiresAt?: number;

  constructor(options: CookieOptions = {}, location = globalThis.location) {
    const attrs = Object.fromEntries(Object.entries(options).map(([name, value]) => [name.toLowerCase(), value]));
    const { path, domain, samesite, priority, expires } = attrs;
    const safePath = typeof path === "string" && /^\/[\x21-\x3a\x3c-\x7e]*$/.test(path) ? path : "/";
    const sameSite = samesite === "Strict" || samesite === "None" ? samesite : "Lax";
    const parts = [`SameSite=${sameSite}`];
    if (location?.protocol === "https:" || attrs.secure === true || attrs.partitioned === true || sameSite === "None") parts.push("Secure");
    if (location && allowedDomain(domain, location.hostname)) parts.push(`Domain=${domain}`);
    if (attrs.partitioned === true) parts.push("Partitioned");
    if (priority === "Low" || priority === "Medium" || priority === "High") parts.push(`Priority=${priority}`);
    this.scope = `Path=${safePath}; ${parts.join("; ")}`;

    const seconds = attrs["max-age"];
    const hasAge = typeof seconds === "number" && Number.isSafeInteger(seconds);
    this.lifetime = (hasAge ? seconds : MAX_AGE) * 1000;
    if (!hasAge && typeof expires === "string" && new Date(expires).toUTCString() === expires && Number.isFinite(Date.parse(expires))) {
      this.expiresAt = Date.parse(expires);
      this.expiry = `Expires=${expires}`;
    } else {
      this.expiry = `Max-Age=${hasAge ? seconds : MAX_AGE}`;
    }
  }

  get(): string | undefined {
    try {
      const prefix = `${CODE_KEY}=`;
      for (const pair of document.cookie.split(";")) {
        const item = pair.trim();
        if (item.startsWith(prefix)) return decodeURIComponent(item.slice(prefix.length)) || undefined;
      }
    } catch (error) {
      if (!(error instanceof URIError) && !(error instanceof DOMException && error.name === "SecurityError")) throw error;
    }
    return undefined;
  }

  private write(value: string, expiry: string) {
    try {
      // A blocked cookie jar must not prevent a consented, in-page form submission.
      document.cookie = `${CODE_KEY}=${encodeURIComponent(value)}; ${this.scope}; ${expiry}`;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
    }
  }

  set(code: string): number {
    const until = this.expiresAt ?? Date.now() + this.lifetime;
    if (until <= Date.now()) this.delete();
    else this.write(code, this.expiry);
    return until;
  }

  delete(): void {
    this.write("", "Max-Age=0");
  }
}
