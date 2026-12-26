/** Base for server SDK calls carrying an API key. Never infer a host from a
 * relative path or accept URL-parser repairs that change the authority. */
export function sdkApiBase(value: string, allowLocalHttp = false): string {
  const invalid = () => new TypeError("Invalid RefRef apiUrl; use an explicit HTTPS base without credentials, query or fragment");
  if (
    typeof value !== "string" ||
    !/^https?:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/i.test(value)
  ) throw invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // URL errors can include the supplied credentials.
    throw invalid();
  }
  if (url.protocol === "http:") {
    const local = /^(?:localhost|\[::1\]|(?:127|10)\.\d+\.\d+\.\d+|(?:192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+)$/.test(url.hostname);
    if (!allowLocalHttp || !local) throw invalid();
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}
