import { refrefConfig } from "./refref-config";

type LandingWindow = Window & { RefRefAttribution?: { capture(): Promise<void> } };

/** The native script starts capture on load. Do not fetch it before opt-in. */
export async function captureSignup(consent: boolean) {
  const url = new URL(window.location.href);
  const handoff = url.searchParams.has("refref_handoff");
  // A refused or new handoff must not attribute a signup to an older visit.
  if (!consent || handoff)
    document.cookie = "refref_handle=; Path=/; Max-Age=0; SameSite=Lax";
  if (!consent) {
    if (handoff) {
      url.searchParams.delete("refref_handoff");
      window.history.replaceState(window.history.state, "", url);
    }
    return false;
  }
  if (!handoff) return true;
  if ((window as LandingWindow).RefRefAttribution) return captureSettled();
  const script = document.createElement("script");
  try {
    script.src = refrefConfig.attributionScriptUrl;
    script.dataset.apiUrl = refrefConfig.apiUrl;
  } catch {
    return false;
  }
  script.dataset.mobile = "off";
  script.dataset.cookieDomain = "";
  script.referrerPolicy = "no-referrer";
  const loaded = Promise.withResolvers<void>();
  script.onload = () => loaded.resolve();
  script.onerror = () => loaded.reject(new Error("Capture unavailable"));
  document.head.append(script);
  try {
    return await captureSettled(3000, loaded.promise);
  } finally {
    script.remove();
  }
}

/** Loading and exchange share one deadline, including on a failed handoff. */
export async function captureSettled(timeoutMs = 3000, loaded?: Promise<void>): Promise<boolean> {
  const timeout = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => timeout.resolve(false), timeoutMs);
  async function exchange() {
    if (loaded) await loaded;
    await (window as LandingWindow).RefRefAttribution?.capture();
    // A retryable failure leaves the handoff in the URL.
    return !new URLSearchParams(window.location.search).has("refref_handoff");
  }
  try {
    return await Promise.race([exchange(), timeout.promise]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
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
