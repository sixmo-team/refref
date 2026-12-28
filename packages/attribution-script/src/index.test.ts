/// <reference lib="es2024.promise" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type CaptureResponse = { ok: boolean; status: number; json(): Promise<unknown> };
type Fetch = (
  url: string,
  init: { body: string; credentials: string },
) => Promise<CaptureResponse>;
const answer = (status: number, body: unknown = {}) => ({
  ok: status < 300,
  status,
  json: () => Promise.resolve(body),
});
const handled = (handle: string) => answer(200, { handle });
const sent = (fetcher: { mock: { calls: Parameters<Fetch>[] } }) =>
  fetcher.mock.calls.map((call) => JSON.parse(call[1].body) as unknown);
/** The JSDOM instance of the Vitest environment; its cookie jar refuses a
 * public suffix as a browser does. */
declare const jsdom: {
  reconfigure(options: { url: string }): void;
  cookieJar: { getCookieStringSync(url: string): string; removeAllCookiesSync(): void };
};

let cookieWrites: string[];
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("VITE_REFREF_API_ENDPOINT", "https://api.example.test");
  vi.stubEnv("VITE_ASSETS_URL", "https://cdn.acme.test");
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, callback: () => Promise<void>) => callback(),
    },
  });
  document.cookie = "refref_handle=; Max-Age=0; Path=/";
  cookieWrites = [];
  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie")!;
  vi.spyOn(document, "cookie", "set").mockImplementation((value: string) => {
    cookieWrites.push(value);
    cookie.set!.call(document, value);
  });
  window.history.replaceState({}, "", "/?refref_handoff=signed-token&keep=1");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(window, "RefRefAttribution");
  jsdom.cookieJar.removeAllCookiesSync();
  jsdom.reconfigure({ url: "http://localhost:3000/" });
});
/** Loads the script as a script tag with these data attributes would. */
async function load(dataset: Record<string, string> = {}) {
  const script = document.createElement("script");
  Object.assign(script.dataset, dataset);
  vi.spyOn(document, "currentScript", "get").mockReturnValue(script);
  return (await import("./index")).default;
}

describe("handoff exchange with RefRef", () => {
  it("exchanges the handoff, keeps the handle in a first-party cookie, and removes only the handoff", async () => {
    const fetcher = vi.fn<Fetch>().mockResolvedValue(handled("hdl_first"));
    vi.stubGlobal("fetch", fetcher);
    window.history.replaceState({}, "", "/signup?refref_handoff=t&keep=1#f");
    const api = await load({ apiUrl: "https://api.example.test/" });
    await api.capture();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.example.test/v1/capture",
      expect.objectContaining({
        method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      }),
    );
    expect(sent(fetcher)).toEqual([{ handoffToken: "t" }]);
    expect(cookieWrites.at(-1)).toBe(
      `refref_handle=hdl_first; Path=/; Max-Age=${90 * 86400}; SameSite=Lax`,
    );
    expect(document.cookie).toContain("refref_handle=hdl_first");
    expect(window.location.href).toMatch(/\/signup\?keep=1#f$/);
  });
  it("presents the handle that the browser holds and writes the cookie domain", async () => {
    jsdom.reconfigure({ url: "https://shop.example.test/?refref_handoff=signed-token" });
    document.cookie = "refref_handle=hdl_held; Path=/; Domain=example.test";
    const fetcher = vi.fn<Fetch>().mockResolvedValue(handled("hdl_held"));
    vi.stubGlobal("fetch", fetcher);
    await (await load({ cookieDomain: "example.test" })).capture();
    expect(sent(fetcher)).toEqual([
      { handoffToken: "signed-token", handle: "hdl_held" },
    ]);
    expect(cookieWrites.at(-1)).toMatch(/; Domain=example\.test$/);
    expect(jsdom.cookieJar.getCookieStringSync("https://app.example.test/")).toBe("refref_handle=hdl_held");
  });
  it("shares the handle with every subdomain of the registrable domain", async () => {
    jsdom.reconfigure({
      url: "https://www.acme.co.uk/?refref_handoff=signed-token",
    });
    vi.stubGlobal("fetch", vi.fn<Fetch>().mockResolvedValue(handled("hdl_1")));
    await (await load()).capture();
    expect(cookieWrites.at(-1)).toMatch(/; Secure; Domain=acme\.co\.uk$/);
    // A subdomain gets the handle, and no test cookie is left.
    expect(jsdom.cookieJar.getCookieStringSync("https://app.acme.co.uk/")).toBe(
      "refref_handle=hdl_1",
    );
  });
  it.each(["sibling.example.org", "example.org; SameSite=None", "example.org\n"])(
    "does not accept an unrelated or malformed cookie domain %j", async (cookieDomain) => {
      jsdom.reconfigure({ url: "https://shop.example.org/?refref_handoff=t" });
      vi.stubGlobal("fetch", vi.fn<Fetch>().mockResolvedValue(handled("hdl_local")));
      await (await load({ cookieDomain })).capture();
      expect(cookieWrites.at(-1)).toBe("refref_handle=hdl_local; Path=/; Max-Age=7776000; SameSite=Lax; Secure");
      expect(document.cookie).toBe("refref_handle=hdl_local");
      expect(jsdom.cookieJar.getCookieStringSync("https://sibling.example.org/")).toBe("");
    },
  );

  it.each(["bad%20cookie", "truncated=handle", "x".repeat(513)])(
    "does not let a malformed cookie consume a valid handoff: %s", async (value) => {
      document.cookie = `refref_handle=${value}; Path=/`;
      const fetcher = vi.fn<Fetch>().mockResolvedValue(handled("hdl_new"));
      vi.stubGlobal("fetch", fetcher);
      await (await load()).capture();
      expect(sent(fetcher)).toEqual([{ handoffToken: "signed-token" }]);
      expect(document.cookie).toContain("refref_handle=hdl_new");
    },
  );

  it("removes only the processed handoff when the next one is rate limited", async () => {
    // Older WebViews ignore the optional value argument.
    const remove = Reflect.get(URLSearchParams.prototype, "delete");
    vi.spyOn(URLSearchParams.prototype, "delete").mockImplementation(function (this: URLSearchParams, name) {
      remove.call(this, name);
    });
    // Start on a clean page so auto-capture cannot race the explicit SPA capture.
    window.history.replaceState({}, "", "/?keep=1");
    const fetcher = vi.fn<Fetch>().mockResolvedValueOnce(answer(400)).mockResolvedValueOnce(answer(429));
    vi.stubGlobal("fetch", fetcher);
    const api = await load();
    window.history.replaceState({}, "", "/?refref_handoff=old&refref_handoff=new&keep=1");
    await api.capture();
    expect(sent(fetcher)).toEqual([{ handoffToken: "old" }, { handoffToken: "new" }]);
    expect(window.location.search).toBe("?refref_handoff=new&keep=1");

    fetcher.mockResolvedValue(handled("hdl_retry"));
    await api.capture();
    expect(sent(fetcher)).toEqual([{ handoffToken: "old" }, { handoffToken: "new" }, { handoffToken: "new" }]);
    expect(window.location.search).toBe("?keep=1");
    expect(document.cookie).toContain("refref_handle=hdl_retry");
  });

  it("sends no request and writes no cookie without a handoff", async () => {
    window.history.replaceState({}, "", "/?refcode=untrusted");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await (await load()).capture();
    expect(fetcher).not.toHaveBeenCalled();
    expect(cookieWrites).toEqual([]);
  });
  it("shares one exchange and captures a newer same-document arrival before it resolves", async () => {
    let resolveFirst!: (value: CaptureResponse) => void;
    const fetcher = vi
      .fn<Fetch>()
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValue(handled("hdl_newer"));
    vi.stubGlobal("fetch", fetcher);
    const api = await load();
    const pending = api.capture();
    expect(api.capture()).toBe(pending);
    window.history.replaceState({}, "", "/signup?refref_handoff=newer#form");
    resolveFirst(handled("hdl_first"));
    await pending;
    // Automatic capture still links the arrivals, without publishing a stale handle.
    expect(sent(fetcher)).toEqual([
      { handoffToken: "signed-token" },
      { handoffToken: "newer", handle: "hdl_first" },
    ]);
    expect(cookieWrites).toEqual([expect.stringMatching(/^refref_handle=hdl_newer;/)]);
    expect(window.location.href).toMatch(/\/signup#form$/);
  });

  it("only starts a consent-gated capture with a live grant and ignores withdrawal during JSON decoding", async () => {
    document.cookie = "merchant=private; Path=/";
    cookieWrites = [];
    const body = Promise.withResolvers<unknown>();
    const fetcher = vi.fn<Fetch>().mockResolvedValue({ ...answer(200), json: () => body.promise });
    vi.stubGlobal("fetch", fetcher);
    const api = await load({ refrefConsent: "false" });
    void api.capture();
    expect(fetcher).not.toHaveBeenCalled();
    const grant = new AbortController();
    const pending = api.capture(grant.signal);
    expect(api.capture(grant.signal)).toBe(pending);
    await Promise.resolve();
    grant.abort();
    body.resolve({ handle: "hdl_late" });
    await pending;
    await api.capture(grant.signal);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cookieWrites).toEqual([]);
    expect(document.cookie).toBe("merchant=private");
    expect(window.location.search).toBe("?refref_handoff=signed-token&keep=1");
  });

  it("withdraws a completed grant at its original domain after SPA navigation", async () => {
    jsdom.reconfigure({ url: "https://shop.acme.co.uk/?refref_handoff=first" });
    document.cookie = "merchant=kept; Path=/";
    vi.stubGlobal("fetch", vi.fn<Fetch>().mockResolvedValue(handled("hdl_owned")));
    const api = await load({ refrefConsent: "false" });
    const grant = new AbortController();
    await api.capture(grant.signal);
    const sibling = "https://app.acme.co.uk/";
    expect(jsdom.cookieJar.getCookieStringSync(sibling)).toBe("refref_handle=hdl_owned");

    window.history.replaceState({}, "", "/other?refref_handoff=next#keep");
    cookieWrites = [];
    grant.abort();
    expect(jsdom.cookieJar.getCookieStringSync(sibling)).toBe("");
    expect(document.cookie).toBe("merchant=kept");
    expect(cookieWrites).toEqual([expect.stringMatching(/Max-Age=0;.*Secure; Domain=acme\.co\.uk$/)]);
    expect(window.location.href).toMatch(/\/other\?refref_handoff=next#keep$/);
  });

  it("does not let an old grant revoke a later automatic capture of the same handle", async () => {
    window.history.replaceState({}, "", "/");
    vi.stubGlobal("fetch", vi.fn<Fetch>().mockResolvedValue(handled("hdl_shared")));
    const api = await load();
    const grant = new AbortController();
    window.history.replaceState({}, "", "/?refref_handoff=first");
    await api.capture(grant.signal);
    window.history.replaceState({}, "", "/?refref_handoff=automatic");
    await api.capture();
    grant.abort();
    expect(document.cookie).toBe("refref_handle=hdl_shared");
  });

  it("does not apply one grant to a later SPA handoff while awaiting a lock or response", async () => {
    const lock = Promise.withResolvers<void>();
    vi.stubGlobal("navigator", {
      locks: { request: (_name: string, work: () => Promise<void>) => lock.promise.then(work) },
    });
    const first = Promise.withResolvers<CaptureResponse>();
    const fetcher = vi.fn<Fetch>().mockReturnValueOnce(first.promise).mockResolvedValue(handled("hdl_new"));
    vi.stubGlobal("fetch", fetcher);
    const api = await load({ refrefConsent: "false" });
    const waiting = api.capture(new AbortController().signal);
    window.history.replaceState({}, "", "/?refref_handoff=another");
    lock.resolve();
    await Promise.resolve();
    expect(fetcher).not.toHaveBeenCalled();
    await waiting;

    const pending = api.capture(new AbortController().signal);
    await Promise.resolve();
    window.history.replaceState({}, "", "/?refref_handoff=next#keep");
    first.resolve(handled("hdl_old"));
    await pending;
    expect(sent(fetcher)).toEqual([{ handoffToken: "another" }]);
    expect(cookieWrites).toEqual([]);
    expect(window.location.href).toMatch(/\/\?refref_handoff=next#keep$/);
  });

  it("ignores superseded responses even when the same handoff is retried and resolves out of order", async () => {
    const old = Promise.withResolvers<CaptureResponse>();
    const fetcher = vi.fn<Fetch>().mockReturnValueOnce(old.promise).mockResolvedValue(handled("hdl_current"));
    vi.stubGlobal("fetch", fetcher);
    vi.stubGlobal("navigator", {});
    const api = await load({ refrefConsent: "false" });
    const first = api.capture(new AbortController().signal);
    const latest = api.capture(new AbortController().signal);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await latest;
    window.history.replaceState({}, "", "/?refref_handoff=signed-token&keep=2");
    old.resolve(handled("hdl_stale"));
    await first;
    expect(cookieWrites).toEqual([expect.stringMatching(/^refref_handle=hdl_current;/)]);
    expect(window.location.search).toBe("?refref_handoff=signed-token&keep=2");
  });
  it.each([
    ["a server error", () => Promise.resolve(answer(503))],
    ["a redirect", () => Promise.resolve(answer(307))],
    ["an empty handle", () => Promise.resolve(handled(""))],
    ["an oversized handle", () => Promise.resolve(handled("x".repeat(513)))],
    ["a rate limit", () => Promise.resolve(answer(429))],
    ["a network failure", () => Promise.reject(new TypeError("offline"))],
  ])(
    "keeps the handoff after %s, never rejects, and retries on the next capture",
    async (_case, failure) => {
      const fetcher = vi.fn<Fetch>().mockImplementation(failure);
      vi.stubGlobal("fetch", fetcher);
      const api = await load();
      await expect(api.capture()).resolves.toBeUndefined();
      expect(window.location.search).toContain("refref_handoff=signed-token");
      expect(cookieWrites).toEqual([]);
      const failed = fetcher.mock.calls.length;
      fetcher.mockResolvedValue(handled("hdl_retry"));
      await api.capture();
      expect(fetcher).toHaveBeenCalledTimes(failed + 1);
      expect(window.location.search).toBe("?keep=1");
      expect(document.cookie).toContain("refref_handle=hdl_retry");
    },
  );
  it("removes a refused handoff and keeps the cookie", async () => {
    document.cookie = "refref_handle=hdl_held; Path=/";
    cookieWrites = [];
    vi.stubGlobal("fetch", vi.fn<Fetch>().mockResolvedValue(answer(400)));
    await (await load()).capture();
    expect(window.location.search).toBe("?keep=1");
    expect(cookieWrites).toEqual([]);
    expect(document.cookie).toContain("refref_handle=hdl_held");
  });
  it("captures without Web Locks", async () => {
    vi.stubGlobal("navigator", {});
    const fetcher = vi.fn<Fetch>().mockResolvedValue(handled("hdl_unlocked"));
    vi.stubGlobal("fetch", fetcher);
    await (await load()).capture();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(document.cookie).toContain("refref_handle=hdl_unlocked");
  });
});

describe("mobile apps", () => {
  const app = {
    playPackageName: "com.acme.app",
    appStoreId: "1234567890",
    androidRedirect: true,
    iosInterstitial: true,
    brand: {
      name: "Acme",
      logoUrl: "https://cdn.acme.test/logo.png",
      logoDarkUrl: "https://cdn.acme.test/logo-dark.png",
      iconUrl: "https://cdn.acme.test/icon.png",
      color: "#0e7490",
    },
    showBranding: true,
  };
  const agents = {
    android:
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
    androidTablet:
      "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    iPhone:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    // iPadOS reports a desktop browser.
    iPad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
    desktop:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  };
  const playUrl = (pkg: string) =>
    `https://play.google.com/store/apps/details?id=${pkg}&referrer=refref_handle%3Dhdl_phone`;

  beforeEach(() => {
    // JSDOM has no constructable stylesheets in shadow roots.
    Object.defineProperty(ShadowRoot.prototype, "adoptedStyleSheets", {
      configurable: true,
      writable: true,
      value: [],
    });
  });
  afterEach(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    Reflect.deleteProperty(ShadowRoot.prototype, "adoptedStyleSheets");
    document.body.replaceChildren();
  });

  /**
   * Loads the script on a browser with this user agent; the capture answers
   * with the body. JSDOM does not navigate, so the location records the
   * navigations of the script.
   */
  async function arrive(
    userAgent: string,
    body: unknown,
    dataset: Record<string, string> = {},
    browser: Record<string, unknown> = {},
  ) {
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValue(undefined);
    vi.stubGlobal("navigator", {
      userAgent,
      clipboard: { writeText },
      ...browser,
    });
    const replace = vi.fn<(url: string) => void>();
    const assign = vi.fn<(url: string) => void>();
    // The other properties read the real location, which has no
    // configurable property to proxy.
    const location = window.location;
    vi.stubGlobal(
      "location",
      new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "replace"
              ? replace
              : key === "assign"
                ? assign
                : (Reflect.get(location, key) as unknown),
        },
      ),
    );
    const fetcher = vi.fn<Fetch>().mockResolvedValue(answer(200, body));
    vi.stubGlobal("fetch", fetcher);
    const api = await load(dataset);
    await api.capture();
    return { replace, assign, writeText, fetcher, api };
  }
  const interstitial = () =>
    document.querySelector("refref-app-interstitial")?.shadowRoot ?? null;
  const button = (name: string) => {
    const found = [...(interstitial()?.querySelectorAll("button") ?? [])].find(
      (node) => node.textContent === name,
    );
    if (!found) throw new Error(`No button ${name}`);
    return found;
  };
  /** A capture response with the app, with these changes. */
  const respond = (changes: Record<string, unknown> = {}) => ({
    handle: "hdl_phone",
    app: { ...app, ...changes },
  });

  it.each([agents.android, agents.iPhone])(
    "does nothing when the capture response has no app (%s)",
    async (agent) => {
      const { replace, assign } = await arrive(agent, { handle: "hdl_phone" });
      expect(document.cookie).toContain("refref_handle=hdl_phone");
      expect(replace).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
      expect(interstitial()).toBeNull();
    },
  );

  it.each([
    ["a desktop browser", agents.desktop],
    ["an iPad", agents.iPad],
    ["an Android tablet", agents.androidTablet],
  ])("does nothing on %s", async (_case, agent) => {
    const { replace } = await arrive(agent, respond());
    expect(replace).not.toHaveBeenCalled();
    expect(interstitial()).toBeNull();
  });

  it.each([
    undefined, "", "undefined", "/tracking", "//foreign.test",
    "http://api.example.test", "https://user@api.example.test",
    "https://api.example.test?", "https://api.example.test/#fragment",
  ])("keeps the handoff without a trusted API base (%j)", async (apiUrl) => {
    vi.stubEnv("VITE_REFREF_API_ENDPOINT", undefined);
    const { fetcher } = await arrive(agents.iPhone, respond(), apiUrl === undefined ? {} : { apiUrl });
    expect(fetcher).not.toHaveBeenCalled();
    expect(window.location.search).toBe("?refref_handoff=signed-token&keep=1");
    expect(interstitial()).toBeNull();
    expect(cookieWrites).toEqual([]);
  });

  it("does nothing without a handoff on this page load", async () => {
    window.history.replaceState({}, "", "/?refcode=untrusted");
    document.cookie = "refref_handle=hdl_phone; Path=/";
    const { replace, fetcher } = await arrive(agents.android, respond());
    expect(fetcher).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(interstitial()).toBeNull();
  });

  it.each([
    { androidRedirect: "false" }, { playPackageName: "bad package" },
  ])("requires real Android consent and a valid store package: %j", async (changes) => {
    const { replace } = await arrive(agents.android, respond(changes));
    expect(replace).not.toHaveBeenCalled();
    expect(document.cookie).toContain("refref_handle=hdl_phone");
  });

  it.each([{ iosInterstitial: "false" }, { appStoreId: "123?track=yes" }])(
    "requires real iOS consent and a valid store identifier: %j", async (changes) => {
      await arrive(agents.iPhone, respond(changes));
      expect(interstitial()).toBeNull();
    },
  );

  it("captures and displays the installed brand without URL.canParse on older iPhones", async () => {
    vi.stubGlobal("URL", Object.defineProperty(class extends URL {}, "canParse", { value: undefined }));
    await arrive(agents.iPhone, respond());
    expect(document.cookie).toBe("refref_handle=hdl_phone");
    expect(interstitial()?.querySelector("img")?.src).toBe(app.brand.logoUrl);
    button("Continue on the website").click();
  });

  it.each([true, false])("waits for the body without trapping Tab; withdrawal before DOM ready: %s", async (withdraw) => {
    const body = document.body;
    body.remove();
    try {
      const { api } = await arrive(agents.iPhone, respond(), { refrefConsent: "false" });
      const grant = new AbortController();
      await api.capture(grant.signal);
      const tab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
      expect(document.dispatchEvent(tab)).toBe(true);
      if (withdraw) grant.abort();
      document.documentElement.append(body);
      document.dispatchEvent(new Event("DOMContentLoaded"));
      expect(Boolean(interstitial())).toBe(!withdraw);
      grant.abort();
      expect(interstitial()).toBeNull();
    } finally {
      if (!body.isConnected) document.documentElement.append(body);
    }
  });

  it("dismisses a stale invitation when a newer handoff is refused", async () => {
    const { api, fetcher } = await arrive(agents.iPhone, respond());
    expect(interstitial()).not.toBeNull();
    window.history.replaceState({}, "", "/?refref_handoff=another");
    fetcher.mockResolvedValueOnce(answer(403));
    await api.capture();
    expect(interstitial()).toBeNull();
  });

  it("withdraws a completed iOS grant even while a copy is in progress", async () => {
    const { api, assign } = await arrive(agents.iPhone, respond(), { refrefConsent: "false" });
    const grant = new AbortController();
    await api.capture(grant.signal);
    button("Open the App Store").click();
    grant.abort();
    await Promise.resolve();
    expect(interstitial()).toBeNull();
    expect(document.cookie).toBe("");
    expect(assign).not.toHaveBeenCalled();
  });

  it("protects the newer invitation and an independently replaced cookie on withdrawal", async () => {
    const { api, writeText } = await arrive(agents.iPhone, respond(), { refrefConsent: "false" });
    const first = new AbortController();
    const next = new AbortController();
    await api.capture(first.signal);
    const oldOpen = button("Open the App Store");
    const oldDismiss = button("Continue on the website");
    window.history.replaceState({}, "", "/?refref_handoff=another");
    await api.capture(next.signal);
    first.abort();
    // A host can retain removed controls. They no longer own a handle or dialog.
    oldOpen.click();
    oldDismiss.click();
    expect(writeText).not.toHaveBeenCalled();
    expect(document.cookie).toBe("refref_handle=hdl_phone");
    expect(interstitial()).not.toBeNull();

    document.cookie = "refref_handle=unrelated; Path=/";
    next.abort();
    expect(document.cookie).toBe("refref_handle=unrelated");
    expect(interstitial()).toBeNull();
  });

  it("does not open the store after a pending copy if the user chose to stay", async () => {
    const { assign } = await arrive(agents.iPhone, respond());
    button("Open the App Store").click();
    button("Continue on the website").click();
    await Promise.resolve();
    expect(assign).not.toHaveBeenCalled();
    expect(interstitial()).toBeNull();
  });

  it("sends an Android phone to Google Play with the handle in the install referrer", async () => {
    const { replace } = await arrive(agents.android, respond());
    expect(replace).toHaveBeenCalledExactlyOnceWith(playUrl("com.acme.app"));
    expect(document.cookie).toContain("refref_handle=hdl_phone");
    expect(window.location.search).toBe("?keep=1");
    expect(interstitial()).toBeNull();
  });

  it.each([
    ["a tablet agent with a mobile hint", agents.androidTablet, true, {}, 1],
    ["a phone agent with a desktop hint", agents.android, false, {}, 0],
    ["the switch off", agents.android, true, { androidRedirect: false }, 0],
  ])(
    "prefers the client hint for an Android phone and needs the switch: %s",
    async (_case, agent, mobile, changes, redirects) => {
      const { replace } = await arrive(
        agent,
        respond(changes),
        {},
        { userAgentData: { mobile } },
      );
      expect(replace).toHaveBeenCalledTimes(redirects);
    },
  );

  it("shows the iOS interstitial, copies a link with the handle, and then opens the App Store", async () => {
    const { assign, writeText, replace } = await arrive(
      agents.iPhone,
      respond(),
    );
    expect(replace).not.toHaveBeenCalled();
    const root = interstitial();
    const dialog = root?.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(root?.getElementById("title")?.textContent).toBe(
      "Get Acme on the App Store",
    );
    expect(root?.querySelector(".name")?.textContent).toBe("Acme");
    expect(root?.getElementById("note")?.textContent).toMatch(/copies a link/);
    expect(root?.querySelector("img")?.getAttribute("src")).toBe(
      app.brand.logoUrl,
    );
    expect(root?.querySelector("img")?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(
      root
        ?.querySelector('source[media="(prefers-color-scheme: dark)"]')
        ?.getAttribute("srcset"),
    ).toBe(app.brand.logoDarkUrl);
    expect(
      root?.querySelector<HTMLAnchorElement>("a.badge")?.getAttribute("href"),
    ).toBe("https://refref.ai");
    expect(root?.adoptedStyleSheets).toHaveLength(1);
    // Focus moves into the dialog.
    expect(root?.activeElement).toBe(button("Open the App Store"));
    button("Open the App Store").click();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      "http://localhost:3000/?refref_handle=hdl_phone",
    );
    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledExactlyOnceWith(
        "https://apps.apple.com/app/id1234567890",
      ),
    );
  });

  it.each([
    "https://foreign.test/dark.png",
    "https://user@cdn.acme.test/dark.png",
    "https://cdn.acme.test/dark.png 1x, https://foreign.test/alt.png 2x",
    "https://cdn.acme.test/dark.png,https://foreign.test/alt.png",
  ])("does not activate an untrusted dark srcset (%s)", async (logoDarkUrl) => {
    await arrive(agents.iPhone, respond({ brand: { ...app.brand, logoDarkUrl } }));
    expect(interstitial()?.querySelector("source")).toBeNull();
    expect(interstitial()?.querySelector("img")?.src).toBe(app.brand.logoUrl);
  });

  it.each([undefined, "https://other.example.test"])("uses text alone outside the configured asset origin (%j)", async (origin) => {
    vi.stubEnv("VITE_ASSETS_URL", origin);
    await arrive(agents.iPhone, respond());
    expect(interstitial()?.querySelector(".name")?.textContent).toBe("Acme");
    expect(interstitial()?.querySelector("img,source")).toBeNull();
  });

  it("keeps the focus in the dialog: Tab and Shift+Tab cycle its controls", async () => {
    await arrive(agents.iPhone, respond());
    const root = interstitial();
    const tab = (shiftKey = false) =>
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true }),
      );
    const badge = root?.querySelector("a.badge");
    tab();
    expect(root?.activeElement).toBe(button("Continue on the website"));
    tab();
    expect(root?.activeElement).toBe(badge);
    tab();
    expect(root?.activeElement).toBe(button("Open the App Store"));
    tab(true);
    expect(root?.activeElement).toBe(badge);
  });

  it("releases Tab when an SPA removes the interstitial", async () => {
    await arrive(agents.iPhone, respond());
    interstitial()!.host.remove();
    expect(document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }))).toBe(true);
  });

  it("replaces an open interstitial when a later arrival on the page shows one", async () => {
    for (const old of document.querySelectorAll("refref-app-interstitial"))
      old.remove();
    const { api } = await arrive(agents.iPhone, respond());
    window.history.replaceState({}, "", "/?refref_handoff=second-token");
    await api.capture();
    expect(document.querySelectorAll("refref-app-interstitial")).toHaveLength(
      1,
    );
  });

  it.each([
    [
      "the copy is refused",
      { writeText: () => Promise.reject(new Error("NotAllowedError")) },
    ],
    // An insecure page has no Clipboard API.
    ["the page has no Clipboard API", null],
  ])("opens the App Store when %s", async (_case, clipboard) => {
    const { assign } = await arrive(
      agents.iPhone,
      respond(),
      {},
      { clipboard },
    );
    button("Open the App Store").click();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
  });

  it.each([
    ["its secondary button", () => button("Continue on the website").click()],
    [
      "Escape",
      () =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    ],
  ])("dismisses the interstitial with %s", async (_case, dismiss) => {
    const { assign } = await arrive(agents.iPhone, respond());
    dismiss();
    expect(interstitial()).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it("shows the icon without a logo and no badge when the Program hides it", async () => {
    await arrive(
      agents.iPhone,
      respond({
        brand: { ...app.brand, logoUrl: null },
        showBranding: false,
      }),
    );
    const root = interstitial();
    expect(root?.querySelector("img")?.getAttribute("src")).toBe(
      app.brand.iconUrl,
    );
    expect(root?.querySelector("source")).toBeNull();
    expect(root?.querySelector("a.badge")).toBeNull();
  });

  it.each([
    ["its switch", { iosInterstitial: false }, false],
    ["constructable stylesheets", {}, true],
  ])("shows no interstitial without %s", async (_case, changes, noSheets) => {
    if (noSheets)
      Reflect.deleteProperty(ShadowRoot.prototype, "adoptedStyleSheets");
    await arrive(agents.iPhone, respond(changes));
    expect(interstitial()).toBeNull();
  });

  it.each([agents.android, agents.iPhone])(
    'turns the behavior off on a page with data-mobile="off" (%s)',
    async (agent) => {
      const { replace } = await arrive(agent, respond(), { mobile: "off" });
      expect(replace).not.toHaveBeenCalled();
      expect(interstitial()).toBeNull();
      expect(document.cookie).toContain("refref_handle=hdl_phone");
    },
  );

  it.each([
    ["com.acme.beta", "com.acme.beta"],
    ["acme", "com.acme.app"],
    ["com.acme.app; x=1", "com.acme.app"],
  ])(
    "takes data-play-package %j and ignores an invalid one",
    async (playPackage, expected) => {
      const { replace } = await arrive(agents.android, respond(), {
        playPackage,
      });
      expect(replace).toHaveBeenCalledExactlyOnceWith(playUrl(expected));
    },
  );

  it.each([
    [" 987 ", "987"],
    ["id987", "1234567890"],
  ])(
    "takes data-app-store-id %j and ignores an invalid one",
    async (appStoreId, expected) => {
      const { assign } = await arrive(agents.iPhone, respond(), {
        appStoreId,
      });
      button("Open the App Store").click();
      await vi.waitFor(() =>
        expect(assign).toHaveBeenCalledExactlyOnceWith(
          `https://apps.apple.com/app/id${expected}`,
        ),
      );
    },
  );
});

it("exchanges a newer SPA handoff even when the previous exchange fails", async () => {
  const first = Promise.withResolvers<CaptureResponse>();
  const fetcher = vi.fn<Fetch>().mockReturnValueOnce(first.promise).mockResolvedValue(handled("hdl_new"));
  vi.stubGlobal("fetch", fetcher);
  const api = await load();
  const pending = api.capture();
  history.replaceState({}, "", "/signup?refref_handoff=new&keep=1");
  expect(api.capture()).toBe(pending);
  first.resolve(answer(503));
  await pending;
  expect(sent(fetcher)).toEqual([{ handoffToken: "signed-token" }, { handoffToken: "new" }]);
  expect(document.cookie).toBe("refref_handle=hdl_new");
  expect(location.search).toBe("?keep=1");
});
