import { parseCookies } from "better-call";

const defaultCookieName = "refref-refcode";

type CookieHeaders = Headers | Record<string, string>;
type CookieRequest = Request | { headers?: CookieHeaders };

export function extractRefcodeFromRequest(
  request: CookieRequest | CookieHeaders,
  cookieName = defaultCookieName,
): string | undefined {
  // A raw header map may itself contain a header named "headers".
  const headers = "headers" in request && typeof request.headers !== "string"
    ? request.headers : request;
  if (!headers) return undefined;
  const value = headers instanceof Headers
    ? headers.get("cookie")
    : Object.entries(headers).find(([key]) => key.toLowerCase() === "cookie")?.[1];
  return typeof value === "string" && value ? parseCookies(value).get(cookieName) || undefined : undefined;
}

/** A direct Better Auth server call can have effective headers but no Request. */
export function extractRefcodeFromContext(
  context: { headers?: CookieHeaders; request?: CookieRequest },
  cookieName?: string,
): string | undefined {
  const source = context.headers ?? context.request;
  return source && extractRefcodeFromRequest(source, cookieName);
}
