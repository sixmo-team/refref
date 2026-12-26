/** A one-shot Core document keeps its cookie on Core. No identity, event
 * object, URL or retry queue survives navigation or a failed delivery. */
export function listenForClientErrors(core: string) {
  let start = 0;
  let count = 0;
  function send(code: "exception" | "rejection") {
    const now = performance.now();
    if (now - start >= 60_000) {
      start = now;
      count = 0;
    }
    if (count++ >= 5) return;
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.referrerPolicy = "no-referrer";
    frame.src = `${core}/apps/v1/local-diagnostics/frame`;
    frame.addEventListener("load", () => frame.contentWindow?.postMessage(code, core), { once: true });
    function done(event: MessageEvent) {
      if (event.origin === core && event.source === frame.contentWindow && event.data === "diagnostics:done")
        clear();
    }
    function clear() {
      window.clearTimeout(timeout);
      window.removeEventListener("message", done);
      window.removeEventListener("pagehide", clear);
      frame.remove();
    }
    const timeout = window.setTimeout(clear, 5_000);
    window.addEventListener("message", done);
    window.addEventListener("pagehide", clear);
    document.body.append(frame);
  }
  window.addEventListener("error", () => send("exception"));
  window.addEventListener("unhandledrejection", () => send("rejection"));
  window.addEventListener("pagehide", () => { count = 0; });
}
