import { CookieManager } from "./CookieManager.js";
import { observeForms } from "./DOMObserver.js";
import { FormManager } from "./FormManager.js";
import { FIELD } from "./constants.js";
import type { AutoAttachMode, CookieOptions } from "./types.js";

// B/F choose the last tag for each setting independently.
function lastAttribute(name: string) {
  if (!host) return undefined;
  const scripts = document.querySelectorAll(`script[${name}]`);
  return scripts[scripts.length - 1]?.getAttribute(name);
}

function cookieOptions(json: string | null | undefined): CookieOptions {
  if (json) {
    try {
      const options: unknown = JSON.parse(json);
      if (options && typeof options === "object" && !Array.isArray(options)) return options as CookieOptions;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      console.warn("Failed to parse data-cookie-options JSON; using defaults");
    }
  }
  return {};
}

interface Attribution {
  getCode(): string | undefined;
  attachTo(form: HTMLFormElement): void;
  attachToAll(): void;
  stopObserver(): void;
  startObserver(): void;
  setConsent(granted: boolean): void;
  rescan(): void;
  teardown(): void;
  restart(): void;
}

function autoAttachMode(): AutoAttachMode {
  const value = lastAttribute("data-auto-attach");
  return value === "false" || value === "all" ? value : "data-refref";
}

function createAttribution(): Attribution {
  let parsing = host?.document.readyState === "loading";
  let mode = autoAttachMode();
  const script = host?.document.currentScript;
  const consent = script ? script.getAttribute("data-refref-consent") : lastAttribute("data-refref-consent");
  const origin = script ? script.getAttribute("data-refref-form-origin") : lastAttribute("data-refref-form-origin");
  const initialOptions = lastAttribute("data-cookie-options");
  let cookies = new CookieManager(cookieOptions(initialOptions));
  const forms = new FormManager(getCode, origin ?? undefined);
  let observer: MutationObserver | undefined;
  // Pending consent must not touch storage. Only an explicit refusal revokes it.
  let permitted: boolean | undefined = consent == null || consent === "true" || consent === "granted" ? true : undefined;
  let active = false;
  let observing = true;
  let code: string | undefined;
  let lastQuery: string | null | undefined;
  let expiresAt = Infinity;
  let timer: number | undefined;

  function disconnect() {
    observer?.disconnect();
    observer = undefined;
  }

  function clear() {
    window.clearTimeout(timer);
    disconnect();
    forms.clear();
    code = undefined;
  }

  function getCode(): string | undefined {
    if (code && Date.now() >= expiresAt) {
      // The final parser tag can still replace this provisional expiry.
      if (parsing) forms.updateCode(undefined);
      else clear();
      return undefined;
    }
    return code;
  }

  // Max-Age normally exceeds the browser's signed 32-bit timeout range.
  function expire() {
    if (getCode()) timer = window.setTimeout(expire, Math.min(0x7fffffff, expiresAt - Date.now()));
  }

  function persist(value: string) {
    window.clearTimeout(timer);
    expiresAt = cookies.set(value, parsing);
    expire();
  }

  // A blocking tag exposes getCode and manual attachment immediately. Wait
  // for the last parser-inserted options before writing or attaching en masse.
  function ready() {
    parsing = false;
    mode = autoAttachMode();
    const options = lastAttribute("data-cookie-options");
    if (options !== initialOptions) {
      cookies = new CookieManager(cookieOptions(options));
      if (permitted === false) cookies.delete();
    }
    if (code) {
      persist(code);
      if (code) forms.updateCode(code);
    }
    if (observing) rescan();
  }

  function rescan() {
    if (!active || !permitted) return;
    const query = new URLSearchParams(window.location.search).get(FIELD);
    const next = lastQuery === undefined ? query || cookies.get() : query !== lastQuery && query;
    lastQuery = query;
    if (next) {
      code = next;
      persist(next);
    }
    const current = getCode();
    if (!current) return;
    if (next) forms.updateCode(current);
    if (parsing) return;
    forms.attachToAll(mode, current);
    if (observing && mode !== "false") observer ??= observeForms(forms, mode, getCode);
  }

  function teardown() {
    if (!active) return;
    active = false;
    clear();
  }

  function restart() {
    if (host?.RefRefAttribution !== RefRefAttribution) return;
    // A restart is not a new click. Once this arrival has expired, only
    // a different query can replace it, even after consent is re-granted.
    if (!active && Date.now() < expiresAt) lastQuery = undefined;
    if (parsing) document.addEventListener("DOMContentLoaded", ready, { once: true });
    active = true;
    observing = true;
    rescan();
  }

  return {
    getCode,
    attachTo(form: HTMLFormElement): void {
      if (active && permitted) forms.attachTo(form, getCode());
    },
    attachToAll(): void {
      if (active && permitted) forms.attachToAll(mode, getCode());
    },
    stopObserver(): void {
      observing = false;
      disconnect();
    },
    startObserver(): void {
      observing = true;
      rescan();
    },
    setConsent(granted: boolean): void {
      if (host?.RefRefAttribution !== RefRefAttribution || (permitted && granted === true)) return;
      permitted = granted === true;
      if (permitted) {
        if (Date.now() < expiresAt) lastQuery = undefined;
        rescan();
      } else {
        clear();
        cookies.delete();
      }
    },
    rescan,
    teardown,
    restart,
  };
}

// The native entry augments Window in its own declarations. A document has
// exactly one owner; a repeated classic import shares that owner's observer.
const host: {
  document: Document;
  RefRefAttribution?: Attribution | { capture(): Promise<void> };
} | undefined = typeof window === "undefined" ? undefined : window;
const incumbent = host?.RefRefAttribution;
const RefRefAttribution: Attribution = incumbent && "getCode" in incumbent ? incumbent : createAttribution();
if (host && !incumbent) {
  host.RefRefAttribution = RefRefAttribution;
  RefRefAttribution.restart();
}
export default RefRefAttribution;
