import { refrefConfig } from "./refref-config";

type LandingWindow = Window & { RefRefAttribution?: { capture(signal: AbortSignal): Promise<void> } };
const handoff = () => new URLSearchParams(window.location.search).get("refref_handoff");
let active: { token: string | null; controller: AbortController; result: Promise<boolean> } | undefined;
let granted: AbortController | undefined;

function ongoingCapture(token: string | null, consent = true) {
  if (!active) return;
  if (consent && active.token === token && !active.controller.signal.aborted) return active.result;
  active.controller.abort();
  active = undefined;
}

/** Never load the landing script before opt-in or reuse a revoked grant. */
export async function captureSignup(consent: boolean) {
  const url = new URL(window.location.href);
  const token = url.searchParams.get("refref_handoff");
  const pending = ongoingCapture(token, consent);
  if (pending) return pending;
  if (!consent || token !== null) {
    // After capture the script owns cleanup; a different visit may have replaced its cookie.
    granted?.abort();
    if (!granted || consent)
      document.cookie = "refref_handle=; Path=/; Max-Age=0; SameSite=Lax";
    granted = undefined;
  }
  if (!consent) {
    if (token !== null) {
      url.searchParams.delete("refref_handoff");
      window.history.replaceState(window.history.state, "", url);
    }
    return false;
  }
  if (token === null) return true;
  if ((window as LandingWindow).RefRefAttribution) return captureSettled();
  const script = document.createElement("script");
  try {
    script.src = refrefConfig.attributionScriptUrl;
    script.dataset.apiUrl = refrefConfig.apiUrl;
  } catch {
    return false;
  }
  // Removing a slow script tag does not prevent the browser executing it.
  script.dataset.refrefConsent = "false";
  script.dataset.mobile = "off";
  script.dataset.cookieDomain = "";
  script.referrerPolicy = "no-referrer";
  const loaded = Promise.withResolvers<void>();
  script.onload = () => loaded.resolve();
  script.onerror = () => loaded.reject(new Error("Capture unavailable"));
  const result = captureSettled(3000, loaded.promise);
  try {
    document.head.append(script);
    return await result;
  } finally {
    script.remove();
  }
}

/** Loading and exchange share one deadline, including on a failed handoff. */
export function captureSettled(timeoutMs = 3000, loaded?: Promise<void>): Promise<boolean> {
  const token = handoff();
  const pending = ongoingCapture(token);
  if (pending) return pending;
  const controller = new AbortController();
  const { signal } = controller;
  const cancelled = Promise.withResolvers<boolean>();
  const cancel = () => cancelled.resolve(false);
  signal.addEventListener("abort", cancel);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  async function exchange() {
    if (loaded) await loaded;
    if (signal.aborted || handoff() !== token) return false;
    await (window as LandingWindow).RefRefAttribution?.capture(signal);
    // A retryable failure leaves the handoff in the URL.
    if (signal.aborted || handoff() !== null) return false;
    if (token !== null) granted = controller;
    return true;
  }
  const result = Promise.race([exchange(), cancelled.promise])
    .catch(() => false)
    .finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (active?.controller === controller) active = undefined;
    });
  active = { token, controller, result };
  return result;
}

export type StoreSession = {
  user: { id: string; email: string; name: string };
  storageBonusMb: number;
  signal: AbortSignal;
};

/** Never revive a cached document with its old user, Widget or token queue. */
export function loadSession(onReady: (session: StoreSession) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const hide = (event: PageTransitionEvent) => {
    controller.abort();
    if (event.persisted) document.body.hidden = true;
  };
  const restore = (event: PageTransitionEvent) => {
    if (event.persisted) window.location.reload();
  };
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", restore);
  void fetch("/api/me", { cache: "no-store", signal })
    .then(async (response) => {
      if (!response.ok) {
        if (!signal.aborted)
          window.location.replace(response.status === 409 ? "/signup" : "/login");
        return;
      }
      const data = (await response.json()) as Omit<StoreSession, "signal">;
      if (!signal.aborted) onReady({ ...data, signal });
    })
    .catch(() => {
      if (!signal.aborted) window.location.replace("/login");
    });
  return () => {
    controller.abort();
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", restore);
  };
}

/** The same tab can retry a lost response, including after a reload. */
export async function purchasePlan(userId: string, planId: string) {
  const key = `acme:purchase:${userId}:${planId}`;
  const requestId = sessionStorage.getItem(key) ?? crypto.randomUUID();
  sessionStorage.setItem(key, requestId);
  const response = await fetch("/api/purchase", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Acme-User": userId },
    body: JSON.stringify({ planId, requestId }),
    redirect: "error",
    signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) {
    if (response.status === 401) window.location.replace("/login");
    if (response.status === 409) window.location.reload();
    throw new Error("Purchase not confirmed");
  }
  const receipt = (await response.json()) as {
    success: boolean;
    invoiceId: string;
    eventId: string;
  };
  if (
    receipt.success !== true ||
    receipt.invoiceId !== `acme-invoice:${requestId}` ||
    typeof receipt.eventId !== "string" ||
    !receipt.eventId
  )
    throw new Error("Invalid purchase receipt");
  sessionStorage.removeItem(key);
}
