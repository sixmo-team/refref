/** A failed or unfinished handoff must not identify an older handle cookie. */
export async function captureSettled(timeoutMs = 3000): Promise<boolean> {
  const attribution = (
    window as Window & { RefRefAttribution?: { capture(): Promise<void> } }
  ).RefRefAttribution;
  if (attribution) {
    const timeout = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => timeout.resolve(false), timeoutMs);
    try {
      const finished = await Promise.race([
        attribution.capture().then(() => true),
        timeout.promise,
      ]);
      if (!finished) return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  // The landing script also resolves after a retryable failure, leaving
  // the unexchanged handoff in the URL.
  return !new URLSearchParams(window.location.search).has("refref_handoff");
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
