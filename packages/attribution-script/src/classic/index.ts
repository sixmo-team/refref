import { CookieManager } from "./CookieManager.js";
import { DOMObserver } from "./DOMObserver.js";
import { FormManager } from "./FormManager.js";
import { FIELD } from "./constants.js";
import type { AutoAttachMode, CookieOptions } from "./types.js";

// B/F choose the last tag for each setting independently.
function lastAttribute(name: string) {
  if (!host) return undefined;
  const scripts = document.querySelectorAll(`script[${name}]`);
  return scripts[scripts.length - 1]?.getAttribute(name);
}

function cookieOptions(): CookieOptions {
  const json = lastAttribute("data-cookie-options");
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

function createAttribution(): Attribution {
  const modeValue = lastAttribute("data-auto-attach");
  const mode: AutoAttachMode = modeValue === "false" || modeValue === "all" ? modeValue : "data-refref";
  const script = globalThis.document?.currentScript;
  const consent = script ? script.getAttribute("data-refref-consent") : lastAttribute("data-refref-consent");
  const origin = script ? script.getAttribute("data-refref-form-origin") : lastAttribute("data-refref-form-origin");
  const cookies = new CookieManager(cookieOptions());
  const forms = new FormManager(getCode, origin ?? undefined);
  const observer = new DOMObserver(forms, mode, getCode);
  let permitted = consent == null || consent === "true" || consent === "granted";
  let active = false;
  let observing = true;
  let code: string | undefined;
  let lastQuery: string | null | undefined;
  let expiresAt = 0;
  let timer: number | undefined;

  function clear() {
    window.clearTimeout(timer);
    observer.stop();
    forms.clear();
    code = undefined;
  }

  function getCode(): string | undefined {
    if (code && Date.now() >= expiresAt) clear();
    return code;
  }

  // Max-Age normally exceeds the browser's signed 32-bit timeout range.
  function expire() {
    if (getCode()) timer = window.setTimeout(expire, Math.min(0x7fffffff, expiresAt - Date.now()));
  }

  function rescan() {
    if (!active || !permitted) return;
    const query = new URLSearchParams(window.location.search).get(FIELD);
    const next = lastQuery === undefined ? query || cookies.get() : query !== lastQuery && query;
    lastQuery = query;
    if (next) {
      window.clearTimeout(timer);
      code = next;
      expiresAt = cookies.set(next);
      expire();
    }
    const current = getCode();
    if (!current) return;
    if (next) forms.updateCode(current);
    forms.attachToAll(mode, current);
    if (observing) observer.start();
  }

  function teardown() {
    if (!active) return;
    active = false;
    clear();
  }

  function restart() {
    if (host?.RefRefAttribution !== RefRefAttribution) return;
    if (!active) lastQuery = undefined;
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
      observer.stop();
    },
    startObserver(): void {
      observing = true;
      rescan();
    },
    setConsent(granted: boolean): void {
      if (host?.RefRefAttribution !== RefRefAttribution || permitted === granted) return;
      permitted = granted === true;
      if (permitted) {
        lastQuery = undefined;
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
const host = globalThis.window as unknown as { RefRefAttribution?: Attribution | { capture(): Promise<void> } } | undefined;
const incumbent = host?.RefRefAttribution;
const RefRefAttribution: Attribution = incumbent && "getCode" in incumbent ? incumbent : createAttribution();
if (host && !incumbent) {
  host.RefRefAttribution = RefRefAttribution;
  RefRefAttribution.restart();
}
export default RefRefAttribution;
