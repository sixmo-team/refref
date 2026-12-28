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
  if (!response.body) throw new Error("Missing response body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  // ReadableStream's iterator cancels on early exit and releases its lock.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error("Response too large");
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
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
