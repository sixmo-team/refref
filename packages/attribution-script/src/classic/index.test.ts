import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type RefRefAttribution from "./index";

declare const jsdom: {
  reconfigure(options: { url: string }): void;
  cookieJar: {
    getCookieStringSync(url: string): string;
    removeAllCookiesSync(): void;
  };
};

const page = "https://shop.example.com/signup";
let api: typeof RefRefAttribution | undefined;
function configure(dataset: Record<string, string>) {
  const script = document.createElement("script");
  Object.assign(script.dataset, dataset);
  document.head.append(script);
}
async function load(dataset: Record<string, string> = {}) {
  configure(dataset);
  // The script captures configuration and initializes on module evaluation.
  api = (await import("./index")).default;
  return api;
}
function form(mark = true) {
  const element = document.createElement("form");
  if (mark) element.setAttribute("data-refref", "");
  document.body.append(element);
  return element;
}
const values = (element: HTMLFormElement) => new FormData(element).getAll("refcode");

beforeEach(() => {
  vi.resetModules();
  jsdom.reconfigure({ url: `${page}?refcode=fresh&refref_handoff=ignored` });
});
afterEach(() => {
  api?.teardown();
  api = undefined;
  Reflect.deleteProperty(window, "RefRefAttribution");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.head.querySelectorAll("script,base").forEach((el) => el.remove());
  jsdom.cookieJar.removeAllCookiesSync();
  jsdom.reconfigure({ url: "http://localhost:3000/" });
});

describe("classic referral forms", () => {
  it("overrides the old cookie, updates an existing input once and ignores handoffs", async () => {
    const requests = vi.fn();
    vi.stubGlobal("fetch", requests);
    document.cookie = "refref-refcode=old; Path=/";
    document.cookie = "refref_handle=untouched; Path=/";
    const tagged = form();
    tagged.innerHTML = '<input name="refcode" type="hidden" value="owner">';
    const plain = form(false);
    const writes = vi.spyOn(document, "cookie", "set");
    const attribution = await load();
    expect(window.RefRefAttribution).toBe(attribution);
    expect(attribution.getCode()).toBe("fresh");
    attribution.attachToAll();
    attribution.attachTo(tagged);
    expect(values(tagged)).toEqual(["fresh"]);
    expect(values(plain)).toEqual([]);
    expect(writes.mock.calls).toHaveLength(1);
    expect(new Set(writes.mock.calls[0]?.[0].split("; "))).toEqual(new Set(["refref-refcode=fresh", "Path=/", "Max-Age=7776000", "SameSite=Lax", "Secure"]));
    expect(document.cookie).toContain("refref_handle=untouched");
    expect(location.search).toContain("refref_handoff=ignored");
    expect(requests).not.toHaveBeenCalled();
    attribution.teardown();
    expect(values(tagged)).toEqual(["owner"]);
  });

  it("uses the last mode and options independently; observes inserted trees and rescans SPA arrivals", async () => {
    configure({ autoAttach: "false", cookieOptions: '{"Max-Age":42}' });
    configure({ cookieOptions: '{"Max-Age":123}' });
    const writes = vi.spyOn(document, "cookie", "set");
    const existing = form(false);
    const attribution = await load({ autoAttach: "all" });
    expect(writes.mock.calls[0]?.[0]).toContain("Max-Age=123");
    expect(values(existing)).toEqual(["fresh"]);
    const container = document.createElement("section");
    const nested = document.createElement("form");
    container.append(nested);
    document.body.append(container);
    await Promise.resolve();
    expect(values(nested)).toEqual(["fresh"]);
    history.replaceState(null, "", "?refcode=next");
    attribution.rescan();
    expect(values(existing)).toEqual(["next"]);
    expect(values(nested)).toEqual(["next"]);
    attribution.stopObserver();
    const late = form(false);
    await Promise.resolve();
    expect(values(late)).toEqual([]);
    attribution.attachTo(late);
    expect(values(late)).toEqual(["next"]);
    attribution.startObserver();
    attribution.startObserver();
    const dynamic = form(false);
    await Promise.resolve();
    expect(values(dynamic)).toEqual(["next"]);
    attribution.teardown();
    expect(values(late)).toEqual([]);
    expect(values(dynamic)).toEqual([]);
    attribution.restart();
    expect(values(dynamic)).toEqual(["next"]);
  });

  it("defers observation, not getCode or manual attachment, and cancels pending startup", async () => {
    const body = document.body;
    body.remove();
    try {
      const attribution = await load();
      expect(attribution.getCode()).toBe("fresh");
      const detached = document.createElement("form");
      attribution.attachTo(detached);
      expect(values(detached)).toEqual(["fresh"]);
      attribution.stopObserver();
      document.documentElement.append(body);
      const late = form();
      document.dispatchEvent(new Event("DOMContentLoaded"));
      await Promise.resolve();
      expect(values(late)).toEqual([]);
      attribution.startObserver();
      expect(values(late)).toEqual(["fresh"]);
    } finally {
      if (!body.isConnected) document.documentElement.append(body);
    }
  });

  it("handles late markup, newly tagged forms and a duplicate import without duplicating fields", async () => {
    const attribution = await load();
    const dynamic = form(false);
    const plain = form(false);
    dynamic.setAttribute("data-refref", "");
    await Promise.resolve();
    expect(values(dynamic)).toEqual(["fresh"]);
    expect(values(plain)).toEqual([]);
    dynamic.insertAdjacentHTML("beforeend", '<input type="hidden" name="refcode" value="owner">');
    await Promise.resolve();
    expect(values(dynamic)).toEqual(["fresh"]);
    vi.resetModules();
    // A second bundle must reuse the installed observer.
    expect((await import("./index")).default).toBe(attribution);
    attribution.stopObserver();
    const after = form();
    await Promise.resolve();
    expect(values(after)).toEqual([]);
  });

  it("uses a late external form control once and restores its value on withdrawal", async () => {
    const tagged = form();
    tagged.id = "signup";
    const attribution = await load();
    const external = document.createElement("section");
    external.innerHTML = '<input form="signup" name="refcode" type="hidden" value="original">';
    document.body.append(external);
    await Promise.resolve();
    expect(values(tagged)).toEqual(["fresh"]);
    attribution.setConsent(false);
    expect(values(tagged)).toEqual(["original"]);
  });

  it("replaces a removed external field and restores its merchant value", async () => {
    const tagged = form();
    tagged.id = "signup";
    const wrapper = document.body.appendChild(document.createElement("section"));
    wrapper.innerHTML = '<input form="signup" name="refcode" type="hidden" value="original">';
    const attribution = await load();
    expect(values(tagged)).toEqual(["fresh"]);
    wrapper.remove();
    await Promise.resolve();
    expect(values(tagged)).toEqual(["fresh"]);
    expect(wrapper.querySelector("input")!.value).toBe("original");
    attribution.setConsent(false);
    expect(values(tagged)).toEqual([]);
  });

  it("restores the previous body and follows the new forms when an SPA swaps the body", async () => {
    const body = document.body;
    const previous = form();
    previous.innerHTML = '<input name="refcode" value="merchant">';
    const attribution = await load();
    expect(values(previous)).toEqual(["fresh"]);
    try {
      body.replaceWith(document.createElement("body"));
      const next = form();
      await Promise.resolve();
      expect(values(previous)).toEqual(["merchant"]);
      expect(values(next)).toEqual(["fresh"]);
      attribution.setConsent(false);
      expect(values(next)).toEqual([]);
    } finally {
      document.body.replaceWith(body);
    }
  });

  it("keeps a single merchant field when a manual attachment moves into a shadow root", async () => {
    const tagged = form();
    tagged.innerHTML = '<input name="refcode" type="hidden" value="merchant">';
    const attribution = await load({ autoAttach: "false" });
    attribution.attachTo(tagged);
    const shadow = document.body.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
    shadow.append(tagged);
    attribution.attachTo(tagged);
    expect(values(tagged)).toEqual(["fresh"]);
    attribution.setConsent(false);
    expect(values(tagged)).toEqual(["merchant"]);
  });

  it("reconnects a marked form after its fields are cleared by an SPA", async () => {
    const tagged = form();
    await load();
    tagged.replaceChildren();
    await Promise.resolve();
    expect(values(tagged)).toEqual(["fresh"]);
  });

  it("keeps explicit attachment in false mode including empty values and preserves owner input without a code", async () => {
    const tagged = form();
    const attribution = await load({ autoAttach: "false" });
    attribution.attachToAll();
    expect(values(tagged)).toEqual([]);
    attribution.attachTo(tagged);
    expect(values(tagged)).toEqual(["fresh"]);
    history.replaceState(null, "", "?refcode=switched");
    attribution.rescan();
    expect(values(tagged)).toEqual(["switched"]);
    attribution.teardown();
    history.replaceState(null, "", "/");
    jsdom.cookieJar.removeAllCookiesSync();
    attribution.restart();
    expect(attribution.getCode()).toBeUndefined();
    attribution.attachTo(tagged);
    expect(tagged.querySelector("input")?.type).toBe("hidden");
    expect(values(tagged)).toEqual([""]);
    const withInput = form();
    withInput.innerHTML = '<input name="refcode" value="mine">';
    attribution.attachTo(withInput);
    expect(values(withInput)).toEqual(["mine"]);
  });

  it("does not leak to external actions, submit overrides or a cross-origin base", async () => {
    const foreign = form();
    foreign.action = "https://outside.example/collect";
    const unsafe = form();
    unsafe.id = "unsafe";
    document.body.insertAdjacentHTML("beforeend", '<button form="unsafe" formaction="//outside.example/">Pay</button>');
    const approved = form();
    approved.action = "https://auth.example/signup";
    const local = form();
    local.action = "/signup";
    const attribution = await load({ refrefFormOrigin: "https://auth.example" });
    attribution.attachTo(foreign);
    expect(values(foreign)).toEqual([]);
    expect(values(unsafe)).toEqual([]);
    expect(values(approved)).toEqual(["fresh"]);
    expect(values(local)).toEqual(["fresh"]);
    local.action = "https://auth.example.attacker.test/";
    local.dispatchEvent(new Event("submit", { bubbles: true }));
    expect(values(local)).toEqual([]);
    document.head.insertAdjacentHTML("beforeend", '<base href="https://outside.example/">');
    const relative = form();
    relative.setAttribute("action", "/pay");
    attribution.attachTo(relative);
    expect(values(relative)).toEqual([]);
  });

  it("repairs a reassigned field without populating the foreign form", async () => {
    const local = form();
    const foreign = form(false);
    foreign.id = "external";
    foreign.action = "https://outside.example/collect";
    await load();
    local.querySelector("input")!.setAttribute("form", "external");
    await Promise.resolve();
    expect(values(foreign)).toEqual([]);
    expect(values(local)).toEqual(["fresh"]);
  });

  it("guards a manually attached form moved into a shadow tree before submit", async () => {
    const attribution = await load({ autoAttach: "false" });
    const target = document.createElement("form");
    target.innerHTML = '<input name="refcode" value="merchant">';
    attribution.attachTo(target);
    const root = document.body.appendChild(document.createElement("section")).attachShadow({ mode: "closed" });
    root.append(target);
    expect(values(target)).toEqual(["fresh"]);
    target.action = "https://outside.example/collect";
    target.dispatchEvent(new Event("submit", { bubbles: true }));
    expect(target.querySelector("input")!.value).toBe("merchant");
  });

  it("checks external submitters within the form's own shadow tree", async () => {
    const root = document.body.appendChild(document.createElement("section")).attachShadow({ mode: "open" });
    root.innerHTML = '<form id="shadow"></form><button form="shadow" formaction="https://outside.example/collect"></button>';
    const target = root.querySelector("form")!;
    const attribution = await load();
    attribution.attachTo(target);
    expect(values(target)).toEqual([]);
    root.querySelector("button")!.removeAttribute("formaction");
    attribution.attachTo(target);
    expect(values(target)).toEqual(["fresh"]);
  });

  it("does not claim the native global or read a handle as a code", async () => {
    const native = { capture: async () => {} };
    window.RefRefAttribution = native;
    document.cookie = "refref_handle=held; Path=/";
    const attribution = await load();
    attribution.restart();
    expect(window.RefRefAttribution).toBe(native);
    expect(attribution.getCode()).toBeUndefined();
    expect(document.cookie).toBe("refref_handle=held");
  });
});

describe("classic storage and consent", () => {
  it("refreshes the existing decoded code with secure, scoped attributes", async () => {
    history.replaceState(null, "", page);
    document.cookie = "refref-refcode=abc%2B%3D; Path=/signup; Domain=.example.com";
    const writes = vi.spyOn(document, "cookie", "set");
    const attribution = await load({ cookieOptions: JSON.stringify({
      Domain: ".example.com", Path: "/signup", "Max-Age": 3600,
      Secure: false, SameSite: "Strict", Priority: "High",
    }) });
    expect(attribution.getCode()).toBe("abc+=");
    const cookie = writes.mock.calls[0]?.[0];
    for (const attr of ["refref-refcode=abc%2B%3D", "Path=/signup", "Domain=.example.com", "SameSite=Strict", "Secure", "Max-Age=3600", "Priority=High"]) {
      expect(cookie).toContain(attr);
    }
    expect(jsdom.cookieJar.getCookieStringSync("https://other.example.com/signup")).toBe("refref-refcode=abc%2B%3D");
    expect(jsdom.cookieJar.getCookieStringSync("https://other.example.com/")).toBe("");
    attribution.setConsent(false);
    expect(document.cookie).toBe("");
  });

  it.each(["evil.example.com", "ample.com", "com", ".example.com; Path=/", "example.com\r\n"])('blocks unsafe domain %j and injected attributes', async (Domain) => {
    const writes = vi.spyOn(document, "cookie", "set");
    await load({ cookieOptions: JSON.stringify({
      Domain, Path: "/; Domain=example.com", "max-age": "60; Path=/x",
      SameSite: "None\n", Priority: "High; HttpOnly", "Fake; Domain": "example.com",
    }) });
    expect(new Set(writes.mock.calls[0]?.[0].split("; "))).toEqual(new Set(["refref-refcode=fresh", "Path=/", "Max-Age=7776000", "SameSite=Lax", "Secure"]));
  });

  it("honors lowercase attributes, partitioning and an explicit max age before Expires", async () => {
    const writes = vi.spyOn(document, "cookie", "set");
    const attribution = await load({ cookieOptions: JSON.stringify({
      path: "/signup", partitioned: true, "max-age": 30, samesite: "None",
      expires: "Thu, 01 Jan 1970 00:00:00 GMT",
    }) });
    expect(attribution.getCode()).toBe("fresh");
    const cookie = writes.mock.calls[0]?.[0];
    for (const attr of ["Secure", "Partitioned", "Max-Age=30", "SameSite=None", "Path=/signup"]) {
      expect(cookie).toContain(attr);
    }
  });

  it("accepts a consented in-page arrival even when browser storage is blocked", async () => {
    vi.spyOn(document, "cookie", "set").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const tagged = form();
    const attribution = await load();
    expect(attribution.getCode()).toBe("fresh");
    expect(values(tagged)).toEqual(["fresh"]);
  });

  it("uses safe HTTP defaults on malformed JSON without echoing the supplied data", async () => {
    jsdom.reconfigure({ url: "http://localhost:3000/?refcode=one%3Btwo" });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const writes = vi.spyOn(document, "cookie", "set");
    await load({ cookieOptions: "{broken" });
    expect(warning.mock.calls).toEqual([[expect.stringContaining("data-cookie-options")]]);
    expect(warning.mock.calls.flat().join(" ")).not.toMatch(/broken|one|two/);
    expect(new Set(writes.mock.calls[0]?.[0].split("; "))).toEqual(new Set(["refref-refcode=one%3Btwo", "Path=/", "Max-Age=7776000", "SameSite=Lax"]));
  });

  it("does not auto-fill without a code or recover malformed cookies from other protocols", async () => {
    history.replaceState(null, "", page);
    document.cookie = "refref-refcode=%ZZ; Path=/";
    document.cookie = "refref_refcode=other; Path=/";
    document.cookie = "refref_handle=held; Path=/";
    const tagged = form();
    const attribution = await load();
    expect(attribution.getCode()).toBeUndefined();
    expect(values(tagged)).toEqual([]);
  });

  it("leaves a returning visitor's cookie untouched until explicit refusal and never replays it", async () => {
    history.replaceState(null, "", page);
    document.cookie = "refref-refcode=old; Path=/";
    document.cookie = "refref_handle=untouched; Path=/";
    const attribution = await load({ refrefConsent: "false" });
    expect(document.cookie).toContain("refref-refcode=old");
    attribution.setConsent(false);
    expect(document.cookie).toBe("refref_handle=untouched");
    attribution.setConsent(true);
    expect(attribution.getCode()).toBeUndefined();
  });

  it("applies an explicit refusal during parsing to the final cookie scope", async () => {
    vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    document.cookie = "refref-refcode=old; Path=/signup";
    const attribution = await load({ refrefConsent: "false" });
    attribution.setConsent(false);
    configure({ cookieOptions: '{"Path":"/signup"}' });
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(document.cookie).toBe("");
  });

  it("does not access cookies or attach until consent; revocation removes owned fields and stops observation", async () => {
    const tagged = form();
    const reads = vi.spyOn(document, "cookie", "get");
    const writes = vi.spyOn(document, "cookie", "set");
    const attribution = await load({ refrefConsent: "false" });
    attribution.attachTo(tagged);
    attribution.restart();
    expect(attribution.getCode()).toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(values(tagged)).toEqual([]);
    attribution.setConsent(true);
    expect(values(tagged)).toEqual(["fresh"]);
    attribution.setConsent(false);
    expect(values(tagged)).toEqual([]);
    expect(document.cookie).toBe("");
    const late = form();
    await Promise.resolve();
    expect(values(late)).toEqual([]);
  });

  it("expires live form values even without a navigation and does not replay the same query on rescan", async () => {
    vi.useFakeTimers();
    const tagged = form();
    const attribution = await load({ cookieOptions: '{"Max-Age":2}' });
    expect(values(tagged)).toEqual(["fresh"]);
    vi.advanceTimersByTime(2001);
    attribution.rescan();
    expect(attribution.getCode()).toBeUndefined();
    expect(values(tagged)).toEqual([]);
    attribution.teardown();
    attribution.restart();
    attribution.setConsent(false);
    attribution.setConsent(true);
    expect(attribution.getCode()).toBeUndefined();
    expect(values(tagged)).toEqual([]);
    history.replaceState(null, "", "?refcode=next");
    attribution.rescan();
    expect(values(tagged)).toEqual(["next"]);
  });

  it("does not expose an immediately expired code during parsing", async () => {
    vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    document.cookie = "refref-refcode=old; Path=/";
    const attribution = await load({ cookieOptions: '{"Max-Age":0}' });
    expect(attribution.getCode()).toBeUndefined();
    expect(document.cookie).toBe("refref-refcode=old");
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(document.cookie).toBe("");
  });

  it("applies the final parser lifetime even when an earlier tag would expire the code", async () => {
    vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    const tagged = form();
    const attribution = await load({ cookieOptions: '{"Max-Age":"0"}' });
    expect(attribution.getCode()).toBeUndefined();
    attribution.attachTo(tagged);
    expect(values(tagged)).toEqual([""]);
    configure({ cookieOptions: '{"Max-Age":3600}' });
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(attribution.getCode()).toBe("fresh");
    expect(values(tagged)).toEqual(["fresh"]);
    expect(document.cookie).toBe("refref-refcode=fresh");
  });

  it.each([{ "Max-Age": 0 }, { Expires: "Thu, 01 Jan 1970 00:00:00 GMT" }])("honors immediate expiry %j", async (options) => {
    document.cookie = "refref-refcode=stale; Path=/";
    const tagged = form();
    const attribution = await load({ cookieOptions: JSON.stringify(options) });
    expect(attribution.getCode()).toBeUndefined();
    expect(document.cookie).toBe("");
    expect(values(tagged)).toEqual([]);
  });
});

it.each([
  { mode: undefined, marked: ["fresh"], plain: [] },
  { mode: "all", marked: ["fresh"], plain: ["fresh"] },
  { mode: "false", marked: [], plain: [] },
])("applies mode $mode to existing forms and a batch of five new forms", async ({ mode, marked, plain }) => {
  const tagged = form();
  const untagged = form(false);
  if (mode) configure({ autoAttach: mode });
  // The side-effect entry must first load after the host has set its tags.
  api = (await import("./index")).default;
  expect(document.cookie).toBe("refref-refcode=fresh");
  expect(values(tagged)).toEqual(marked);
  expect(values(untagged)).toEqual(plain);
  const late = Array.from({ length: 5 }, (_, i) => form(i % 2 === 0));
  await Promise.resolve();
  for (const [i, element] of late.entries()) {
    const expected = i % 2 === 0 ? marked : plain;
    expect(values(element)).toEqual(expected);
    expect(element.querySelector("input")?.type).toBe(expected.length ? "hidden" : undefined);
  }
  api.attachTo(untagged);
  expect(values(untagged)).toEqual(["fresh"]);
  expect(values(tagged)).toEqual(marked);
});

it("keeps both forms empty when neither the URL nor storage supplies a code", async () => {
  history.replaceState(null, "", page);
  const tagged = form();
  const plain = form(false);
  const attribution = await load();
  expect(window.RefRefAttribution).toBe(attribution);
  expect(attribution.getCode()).toBeUndefined();
  expect(values(tagged)).toEqual([]);
  expect(values(plain)).toEqual([]);
  expect(document.cookie).toBe("");
});

it("keeps classic text cookie options and expires the form with the cookie", async () => {
  vi.useFakeTimers();
  const writes = vi.spyOn(document, "cookie", "set");
  const tagged = form();
  const attribution = await load({ cookieOptions: '{"Max-Age":"2","SameSite":"strict","Priority":"high"}' });
  const cookie = writes.mock.calls[0]?.[0];
  expect(cookie).toContain("SameSite=Strict");
  expect(cookie).toContain("Priority=High");
  expect(cookie).toContain("Max-Age=2");
  expect(values(tagged)).toEqual(["fresh"]);
  vi.advanceTimersByTime(2001);
  expect(attribution.getCode()).toBeUndefined();
  expect(values(tagged)).toEqual([]);
});

it("restores manual fields after a provisional expiry even with auto-attach off", async () => {
  vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
  const plain = form(false);
  const owned = form(false);
  owned.innerHTML = '<input name="refcode" value="host">';
  const attribution = await load({ autoAttach: "false", cookieOptions: '{"Max-Age":"0"}' });
  attribution.attachTo(plain);
  attribution.attachTo(owned);
  expect(attribution.getCode()).toBeUndefined();
  expect(values(plain)).toEqual([""]);
  expect(values(owned)).toEqual(["host"]);
  configure({ cookieOptions: '{"Max-Age":3600}' });
  document.dispatchEvent(new Event("DOMContentLoaded"));
  expect(values(plain)).toEqual(["fresh"]);
  expect(values(owned)).toEqual(["fresh"]);
  attribution.setConsent(false);
  expect(values(plain)).toEqual([]);
  expect(values(owned)).toEqual(["host"]);
});

it("reconciles manual fields added or repurposed while the document is loading", async () => {
  vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
  const parsed = form(false);
  const renamed = form(false);
  renamed.innerHTML = '<input name="refcode" value="host">';
  const api = await load({ autoAttach: "false", cookieOptions: '{"Max-Age":0}' });
  api.attachTo(parsed);
  api.attachTo(renamed);
  expect(api.getCode()).toBeUndefined();
  parsed.insertAdjacentHTML("beforeend", '<input name="refcode" value="original">');
  const coupon = renamed.querySelector("input")!;
  coupon.name = "coupon";
  coupon.value = "discount";
  configure({ cookieOptions: '{"Max-Age":3600}' });
  document.dispatchEvent(new Event("DOMContentLoaded"));
  expect(values(parsed)).toEqual(["fresh"]);
  expect(values(renamed)).toEqual(["fresh"]);
  expect(new FormData(renamed).get("coupon")).toBe("discount");
  api.teardown();
  expect(values(parsed)).toEqual(["original"]);
  expect(values(renamed)).toEqual([]);
  expect(coupon.value).toBe("discount");
});
