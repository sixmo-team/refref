import { allowedDomain, readCookie } from "../cookie-domain.js";
import { CODE_KEY, MAX_AGE } from "./constants.js";
import type { CookieOptions } from "./types.js";

export class CookieManager {
  private readonly scope: string;
  private readonly expiry: string;
  private readonly lifetime: number;
  private readonly expiresAt?: number;

  constructor(options: CookieOptions = {}, location = globalThis.location) {
    const attrs = Object.fromEntries(Object.entries(options).map(([name, value]) => [name.toLowerCase(), value]));
    const { path, domain, samesite, priority, expires } = attrs;
    const safePath = typeof path === "string" && /^\/[\x21-\x3a\x3c-\x7e]*$/.test(path) ? path : "/";
    const mode = typeof samesite === "string" ? samesite.toLowerCase() : "";
    const sameSite = mode === "strict" ? "Strict" : mode === "none" ? "None" : "Lax";
    const parts = [`SameSite=${sameSite}`];
    if (location?.protocol === "https:" || attrs.secure === true || attrs.partitioned === true || sameSite === "None") parts.push("Secure");
    if (location && allowedDomain(domain, location.hostname)) parts.push(`Domain=${domain}`);
    if (attrs.partitioned === true) parts.push("Partitioned");
    if (typeof priority === "string" && /^(low|medium|high)$/i.test(priority))
      parts.push(`Priority=${priority.charAt(0).toUpperCase()}${priority.slice(1).toLowerCase()}`);
    this.scope = `Path=${safePath}; ${parts.join("; ")}`;

    const age = attrs["max-age"];
    const seconds = typeof age === "string" && /^-?\d+$/.test(age) ? Number(age) : age;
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
      const value = readCookie(CODE_KEY);
      return value && decodeURIComponent(value);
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

  set(code: string, deferWrite: boolean): number {
    const until = this.expiresAt ?? Date.now() + this.lifetime;
    if (!deferWrite) {
      if (until <= Date.now()) this.delete();
      else this.write(code, this.expiry);
    }
    return until;
  }

  delete(): void {
    this.write("", "Max-Age=0");
  }
}
