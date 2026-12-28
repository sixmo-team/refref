import { allowedDomain, readCookie } from "./cookie-domain.js";

/**
 * The landing script: it exchanges the handoff of a referral click with
 * RefRef for the browser's handle, and keeps the handle ID in a first-party
 * cookie. The Project hosts no capture endpoint. On a phone, it then sends
 * the arrival to the store of the Project's app with the handle.
 */
const cookieName = "refref_handle";
const handlePattern = /^[A-Za-z0-9_-]{1,512}$/;
const probeName = "refref_probe";
const cookieMaxAge = 90 * 24 * 60 * 60;
// `document.currentScript` names the loading script only while it runs.
const script = typeof document === "undefined" ? null : document.currentScript;
const apiUrl = captureOrigin(script?.dataset.apiUrl ?? import.meta.env.VITE_REFREF_API_ENDPOINT);

// The standalone landing script also runs on WebViews without URL.canParse.
function parseUrl(value: string) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function captureOrigin(value: string | undefined) {
  if (!value) return;
  const url = parseUrl(value);
  if (!url || (value !== url.origin && value !== `${url.origin}/`)) return;
  if (url.protocol === "https:" || (url.protocol === "http:" &&
      /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname))) return url.origin;
}
const cookieDomain = script?.dataset.cookieDomain;
const consent = script?.dataset.refrefConsent;
const requiresGrant = consent !== undefined && consent !== "true" && consent !== "granted";
// The patterns and the package length limit of
// `packages/types/src/mobile-app.ts`. The script has no runtime dependencies,
// so it keeps a copy.
const androidPackageNamePattern =
  /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const appStoreIdPattern = /^[0-9]{1,20}$/;
// The mobile overrides of the script tag, when they are valid.
const playPackageOverride = override(
  script?.dataset.playPackage,
  androidPackageNamePattern,
);
const appStoreIdOverride = override(
  script?.dataset.appStoreId,
  appStoreIdPattern,
);
const mobileOff = script?.dataset.mobile === "off";

/** The Project's app in the capture response. */
interface App {
  playPackageName: string | null;
  appStoreId: string | null;
  androidRedirect: boolean;
  iosInterstitial: boolean;
  brand: {
    name: string;
    logoUrl: string | null;
    logoDarkUrl: string | null;
    iconUrl: string | null;
    color: string | null;
  };
  showBranding: boolean;
}
/** Closes the open iOS interstitial, if one is open. */
let closeInterstitial: (() => void) | undefined;

const handoff = () =>
  new URL(window.location.href).searchParams.get("refref_handoff");

/**
 * The registrable domain of the page, so that every subdomain (`app.`,
 * `api.`) gets the handle. The browser refuses a cookie on a public suffix
 * such as `co.uk`, so the shortest parent domain that keeps a test cookie is
 * the registrable domain. `localhost` stays host-only.
 */
function registrableDomain(): string | undefined {
  const hostname = window.location.hostname;
  if (!allowedDomain(hostname, hostname)) return;
  const labels = hostname.split(".");
  for (let start = labels.length - 2; start >= 0; start--) {
    const domain = labels.slice(start).join(".");
    document.cookie = `${probeName}=1; Path=/; Domain=${domain}`;
    if (readCookie(probeName)) {
      document.cookie = `${probeName}=; Path=/; Domain=${domain}; Max-Age=0`;
      return domain;
    }
  }
  return undefined;
}

let detachGrant: (() => void) | undefined;

function writeHandle(handle: string, signal?: AbortSignal) {
  const domain = cookieDomain === undefined
    ? registrableDomain()
    : allowedDomain(cookieDomain, window.location.hostname) ? cookieDomain : undefined;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  const scope = `SameSite=Lax${secure}${domain ? `; Domain=${domain}` : ""}`;
  document.cookie = `${cookieName}=${handle}; Path=/; Max-Age=${cookieMaxAge}; ${scope}`;

  // A later capture can renew the very same handle, even without a grant.
  detachGrant?.();
  detachGrant = undefined;
  if (!signal) return;
  const withdraw = () => {
    detachGrant = undefined;
    closeInterstitial?.();
    if (readCookie(cookieName) === handle)
      document.cookie = `${cookieName}=; Path=/; Max-Age=0; ${scope}`;
  };
  signal.addEventListener("abort", withdraw, { once: true });
  detachGrant = () => signal.removeEventListener("abort", withdraw);
}

/** Exchanges one handoff. A failure that a retry can fix keeps the handoff in the URL. */
async function exchange(handoffToken: string, handle: string | undefined, signal?: AbortSignal) {
  const response = await fetch(`${apiUrl}/v1/capture`, {
    method: "POST",
    signal,
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(handle ? { handoffToken, handle } : { handoffToken }),
  });
  if (response.ok) {
    const { handle, app } = (await response.json()) as {
      handle?: unknown;
      app?: App;
    };
    if (typeof handle !== "string" || !handlePattern.test(handle))
      throw new Error("Referral capture returned no handle.");
    return { handle, app };
  }
  if (response.status < 400 || response.status >= 500 || response.status === 429)
    throw new Error("Referral capture failed. A later capture retries it.");
}

interface Capture {
  token: string;
  signal: AbortSignal | undefined;
  promise?: Promise<void>;
}
let pending: Capture | undefined;
const current = (attempt: Capture) => pending === attempt && !attempt.signal?.aborted;

async function drain(attempt: Capture) {
  // The URL or permission may have changed while waiting for the Web Lock.
  let token = handoff();
  if (!current(attempt) || !token || (attempt.signal && token !== attempt.token)) return;
  const stored = readCookie(cookieName);
  let handle = stored && handlePattern.test(stored) ? stored : undefined;
  while (token) {
    // A newer arrival, even a refused one, supersedes the last store invitation.
    closeInterstitial?.();
    // A transient failure leaves this handoff for retry, but a new SPA
    // arrival that joined the same capture still needs its own exchange.
    const result = await exchange(token, handle, attempt.signal).catch(() => null);
    if (!current(attempt)) return;
    const url = new URL(window.location.href);
    const accepted = url.searchParams.get("refref_handoff") === token;
    if (accepted) {
      if (result === null) return;
      if (result) writeHandle(result.handle, attempt.signal);
      // A refused handoff (forged, expired, or of an ended Program) stays refused.
      // Older browsers ignore the value argument of URLSearchParams.delete.
      const remaining = new URLSearchParams();
      for (const [key, value] of url.searchParams) {
        if (key !== "refref_handoff" || value !== token) remaining.append(key, value);
      }
      url.search = remaining.toString();
      window.history.replaceState(window.history.state, "", url);
    }
    // A grant covers only its original handoff. Automatic capture continues
    // linking SPA arrivals without first writing a superseded response.
    token = attempt.signal ? null : handoff();
    if (!token && accepted) return result;
    handle = result?.handle ?? handle;
  }
}

/** A script tag value that matches the pattern, else undefined. */
function override(value: unknown, pattern: RegExp) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 255 && pattern.test(trimmed)
    ? trimmed
    : undefined;
}

/**
 * The phone platform of the browser. An Android tablet has no "Mobile" in
 * its user agent, and iPadOS reports a desktop browser, so tablets get none.
 */
function phone(): "android" | "ios" | undefined {
  const agent = navigator.userAgent;
  if (/iPhone|iPod/.test(agent)) return "ios";
  if (!agent.includes("Android")) return undefined;
  return (navigator.userAgentData?.mobile ?? /Mobile/.test(agent))
    ? "android"
    : undefined;
}

// The brand color can match the dialog (no brand color in dark mode, or a
// very light or dark brand), so the primary button keeps a ring of the
// scheme, and focus outlines use the text color.
const interstitialStyles = `
:host { all: initial; position: fixed; inset: 0; z-index: 2147483647; font-family: system-ui, -apple-system, sans-serif; }
.backdrop { position: absolute; inset: 0; display: flex; align-items: flex-end; justify-content: center; background: rgb(0 0 0 / 0.45); }
.dialog { box-sizing: border-box; width: calc(100% - 32px); max-width: 420px; margin: 16px; padding: 24px; border-radius: 16px; background: #ffffff; color: #18181b; text-align: center; box-shadow: 0 10px 40px rgb(0 0 0 / 0.25); }
.brand { display: flex; flex-direction: column; align-items: center; gap: 8px; }
.brand img { display: block; max-width: 160px; max-height: 48px; }
.name { font-size: 15px; font-weight: 600; }
h2 { margin: 16px 0 8px; font-size: 20px; line-height: 1.3; }
p { margin: 0 0 20px; font-size: 14px; line-height: 1.45; color: #52525b; }
button { display: block; box-sizing: border-box; width: 100%; min-height: 44px; border: 0; border-radius: 10px; font: inherit; font-size: 16px; font-weight: 600; cursor: pointer; }
.primary { background: var(--refref-brand); color: var(--refref-brand-text); box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.15); }
.secondary { margin-top: 8px; background: transparent; color: inherit; }
.badge { display: inline-block; margin-top: 12px; font-size: 12px; color: #71717a; text-decoration: none; }
button:focus-visible, a:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
@media (prefers-color-scheme: dark) {
  .dialog { background: #18181b; color: #fafafa; }
  p, .badge { color: #a1a1aa; }
  .primary { box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.35); }
}`;

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  properties: Partial<HTMLElementTagNameMap[K]>,
  ...children: (Node | string)[]
) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

// The response supplies an image, not permission to load a new origin.
// A source.srcset must also be exactly one URL, not a list of candidates.
function brandAsset(value: string | null) {
  if (!value) return;
  const origin = import.meta.env.VITE_ASSETS_URL;
  if (origin && typeof value === "string" && value.startsWith("https://") &&
      !/[\\,\s]/.test(value)) {
    const url = parseUrl(value);
    if (url?.origin === origin && !url.username && !url.password) return url.href;
  }
  console.warn("RefRef: blocked an image outside the configured asset policy.");
}

/** The logo, with the dark logo under a dark color scheme, else the icon. */
function brandImage(brand: App["brand"]) {
  const logo = brandAsset(brand.logoUrl);
  const src = logo ?? brandAsset(brand.iconUrl);
  if (!src) return [];
  const image = element("img", { alt: "" });
  image.setAttribute("referrerpolicy", "no-referrer");
  image.src = src;
  if (!logo) return [image];
  const dark = brandAsset(brand.logoDarkUrl);
  if (!dark) return [image];
  const source = element("source", { media: "(prefers-color-scheme: dark)", srcset: dark });
  return [element("picture", {}, source, image)];
}

// The WCAG text rule of `readableOn` in `packages/types/src/color-contrast.ts`,
// which the Widget uses; the script keeps a copy.
/** The relative luminance of a `#rrggbb` color. */
function luminance(color: string) {
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const value = parseInt(color.slice(1 + 2 * index, 3 + 2 * index), 16) / 255;
    return (
      sum +
      weight *
        (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    );
  }, 0);
}
const contrast = (a: number, b: number) =>
  (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
/** White or near-black, whichever reads better on the `#rrggbb` color. */
function readableOn(color: string) {
  const value = luminance(color);
  return contrast(1, value) >= contrast(luminance("#111111"), value)
    ? "#ffffff"
    : "#111111";
}

/**
 * The iOS interstitial in a shadow root. Its styles are a constructable
 * stylesheet, so a Content Security Policy needs no `'unsafe-inline'` in
 * `style-src`; a browser without one gets no interstitial. A browser lets a
 * page write to the clipboard only during a tap, so the primary button copies
 * a web URL with the handle, which the app can detect, and then opens the App
 * Store. A failed copy still opens the App Store.
 */
function showInterstitial(handle: string, appStoreId: string, app: App) {
  if (!("adoptedStyleSheets" in ShadowRoot.prototype)) return;
  // A later arrival on the same page replaces an open interstitial.
  closeInterstitial?.();
  const { brand } = app;
  // The default brand color of `packages/types`.
  const color =
    brand.color && /^#[0-9a-f]{6}$/i.test(brand.color)
      ? brand.color
      : "#18181b";
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    `:host { --refref-brand: ${color}; --refref-brand-text: ${readableOn(color)}; }${interstitialStyles}`,
  );
  const host = document.createElement("refref-app-interstitial");
  const shadow = host.attachShadow({ mode: "open" });
  shadow.adoptedStyleSheets = [sheet];
  const primary = element(
    "button",
    { type: "button", className: "primary" },
    "Open the App Store",
  );
  const secondary = element(
    "button",
    { type: "button", className: "secondary" },
    "Continue on the website",
  );
  const badge = app.showBranding
    ? [
        element(
          "a",
          {
            className: "badge",
            href: "https://refref.ai",
            target: "_blank",
            rel: "noopener noreferrer",
          },
          "Powered by RefRef",
        ),
      ]
    : [];
  const dialog = element(
    "div",
    { className: "dialog" },
    element(
      "div",
      { className: "brand" },
      ...brandImage(brand),
      element("span", { className: "name" }, brand.name),
    ),
    element("h2", { id: "title" }, `Get ${brand.name} on the App Store`),
    element(
      "p",
      { id: "note" },
      "The button copies a link, so the app can find your invitation after you install it.",
    ),
    primary,
    secondary,
    ...badge,
  );
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "title");
  dialog.setAttribute("aria-describedby", "note");
  shadow.append(element("div", { className: "backdrop" }, dialog));

  const listeners = new window.AbortController();
  const { signal } = listeners;
  let previous: Element | null;
  const dismiss = () => {
    listeners.abort();
    closeInterstitial = undefined;
    if (!host.isConnected) return;
    host.remove();
    if (previous instanceof HTMLElement) previous.focus();
  };
  // The dialog is modal: Escape closes it, and Tab keeps the focus in it.
  const focusable: HTMLElement[] = [primary, secondary, ...badge];
  const keydown = (event: KeyboardEvent) => {
    if (!host.isConnected || event.key === "Escape") return dismiss();
    if (event.key !== "Tab") return;
    event.preventDefault();
    const at = focusable.indexOf(shadow.activeElement as HTMLElement);
    const next =
      at === -1
        ? event.shiftKey
          ? focusable.length - 1
          : 0
        : (at + (event.shiftKey ? -1 : 1) + focusable.length) %
          focusable.length;
    focusable[next]?.focus();
  };
  primary.addEventListener("click", () => {
    const store = () => {
      if (!signal.aborted && host.isConnected) window.location.assign(`https://apps.apple.com/app/id${appStoreId}`);
    };
    const link = `${window.location.origin}/?refref_handle=${encodeURIComponent(handle)}`;
    try {
      navigator.clipboard.writeText(link).then(store, store);
    } catch {
      store();
    }
  }, { signal });
  secondary.addEventListener("click", dismiss, { signal });
  // A blocking tag in the head can finish the exchange before a body exists.
  const page: { readonly body: HTMLElement | null } = document;
  const mount = () => {
    const body = page.body;
    if (!body) return;
    previous = document.activeElement;
    body.append(host);
    document.addEventListener("keydown", keydown, { signal });
    primary.focus();
  };
  closeInterstitial = dismiss;
  if (page.body) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true, signal });
}

/**
 * After a referral arrival on a phone: Android goes to
 * Google Play with `refref_handle=<handle>` in the install referrer, and an
 * iPhone gets the interstitial, each when its switch is on and its store
 * identifier exists. `data-mobile="off"` turns it off on the page. A failure
 * leaves the page as it is.
 */
function openApp(handle: string, app: App) {
  if (mobileOff) return;
  try {
    const platform = phone();
    if (platform === "android" && app.androidRedirect === true) {
      const pkg = playPackageOverride ?? override(app.playPackageName, androidPackageNamePattern);
      if (pkg)
        window.location.replace(
          `https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}&referrer=${encodeURIComponent(`refref_handle=${handle}`)}`,
        );
    } else if (platform === "ios" && app.iosInterstitial === true) {
      const id = appStoreIdOverride ?? override(app.appStoreId, appStoreIdPattern);
      if (id) showInterstitial(handle, id, app);
    }
  } catch {
    // The page stays as it is.
  }
}

/**
 * Automatic calls share a drain. With data-refref-consent="false", pass
 * a live signal for one handoff and abort it on withdrawal. Reusing the
 * grant shares the exchange; a new grant supersedes it. Always resolves.
 */
export function capture(signal?: AbortSignal): Promise<void> {
  // A later import (including a named import) must defer to the first script.
  if (incumbent) return "capture" in incumbent ? incumbent.capture(signal) : Promise.resolve();
  if (!apiUrl || signal?.aborted || (requiresGrant && !signal)) return Promise.resolve();
  const token = handoff();
  if (pending?.promise && !pending.signal?.aborted &&
      (!signal || (pending.signal === signal && pending.token === token))) return pending.promise;
  if (!token) return Promise.resolve();
  const attempt: Capture = { token, signal };
  pending = attempt;
  // Serialize tabs so they share the first handle. Outside secure contexts,
  // run unlocked. Only this drain's last accepted arrival can open the store.
  const work = () => drain(attempt);
  const result = "locks" in navigator
    ? navigator.locks.request("refref-attribution-capture", work)
    : work();
  attempt.promise = result
    .then((arrival) => {
      if (arrival?.app && current(attempt)) openApp(arrival.handle, arrival.app);
    })
    .catch(() => {
      // The handoff stays in the URL; the next capture retries it.
    })
    .finally(() => {
      if (pending === attempt) pending = undefined;
    });
  return attempt.promise;
}
type NativeAttribution = { capture: typeof capture };
const host: {
  RefRefAttribution?: NativeAttribution | { getCode(): string | undefined };
} | undefined = typeof window === "undefined" ? undefined : window;
const incumbent = host?.RefRefAttribution;
const RefRefAttribution: NativeAttribution = incumbent && "capture" in incumbent ? incumbent : { capture };

declare global {
  interface Window {
    RefRefAttribution: typeof RefRefAttribution;
  }
  // User-Agent Client Hints, which only some browsers have.
  interface Navigator {
    userAgentData?: { mobile: boolean };
  }
}
if (host && !incumbent) {
  host.RefRefAttribution = RefRefAttribution;
  void RefRefAttribution.capture();
}
export default RefRefAttribution;
