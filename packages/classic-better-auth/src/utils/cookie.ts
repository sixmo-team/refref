import { parseCookies } from "better-call";

type CookieHeaders = Headers | Record<string, string>;
type CookieRequest = Request | { headers?: CookieHeaders };

export function extractRefcodeFromRequest(
  request: CookieRequest | CookieHeaders,
  cookieName = "refref-refcode",
): string | undefined {
  const headers = "headers" in request ? request.headers : request;
  if (!headers || typeof headers === "string") return undefined;
  const value = headers instanceof Headers
    ? headers.get("cookie")
    : Object.entries(headers).find(([key]) => key.toLowerCase() === "cookie")?.[1];
  return value ? parseCookies(value).get(cookieName) || undefined : undefined;
}

/** A direct Better Auth server call can have effective headers but no Request. */
export function extractRefcodeFromContext(
  context: { headers?: CookieHeaders; request?: CookieRequest },
  cookieName?: string,
): string | undefined {
  const source = context.headers ?? context.request;
  return source && extractRefcodeFromRequest(source, cookieName);
}
