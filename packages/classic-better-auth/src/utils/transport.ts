export type ReferralApiResult<T> =
  | { success: true; data: T }
  | { success: false; message: string; statusCode?: number; code?: string };

const limit = 256 * 1024;

// Count decoded body bytes, not JS characters or just Content-Length (which
// can be missing or describe a much smaller compressed representation).
async function readJson(response: Response): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    await response.body?.cancel();
    throw new Error("Response too large");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new Error("Response too large");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

/** A classic POST has no general idempotency guarantee. Never follow or
 * retry it, even if a response was lost after the server committed. */
export async function postJson(
  url: string,
  apiKey: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<ReferralApiResult<unknown>> {
  try {
    const deadline = AbortSignal.timeout(5000);
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Api-Key": apiKey },
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (response.ok) return { success: true, data: await readJson(response) };
    // A non-JSON error page still carries an authoritative HTTP status.
    const data = await readJson(response).catch(() => undefined);
    const code = data && typeof data === "object" && "code" in data ? data.code : undefined;
    return {
      success: false,
      message: `API request failed with status ${response.status}`,
      statusCode: response.status,
      ...(typeof code === "string" && /^[A-Z][A-Z0-9_]{0,99}$/.test(code) && { code }),
    };
  } catch {
    return { success: false, message: "Tracking request failed" };
  }
}
