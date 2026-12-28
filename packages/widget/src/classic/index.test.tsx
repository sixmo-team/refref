// @vitest-environment jsdom
/// <reference lib="es2024.promise" />
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { legacyWidgetConfigSchema, legacyWidgetDefaults, validClassicVariable, type LegacyWidgetConfig } from "@refref/types";
import { ClassicPresentation } from "@refref/ui/components/referral-widget/classic-presentation";
import type { RefRefClient } from "./api";

const init = { productId: "store", participantId: "local-only", token: "token", apiUrl: "/tracking" };
const config: LegacyWidgetConfig = {
  position: "top-right", icon: "heart", triggerText: "Подарить другу скидку и получить свою награду",
  productName: "Чай", title: "Приглашение", subtitle: "Делитесь ссылкой", logoUrl: "https://outside.example/logo.png",
  shareMessage: "Вместе & {productName}", referralLink: "https://partner.example/r/fresh",
  enabledPlatforms: { telegram: true, facebook: true, instagram: true, linkedin: true, twitter: true, email: false, whatsapp: true },
  cssVariables: {
    "--widget-primary": "#654321", "--primary": "#123456", "--primary-foreground": "#ffffff",
    "--secondary": "#eee", "--secondary-foreground": "#333", "--muted": "#def", "--muted-foreground": "#456",
    "--radius": "0.5rem", "--font-sans": "Source Serif 4, serif", "--bad": "url(https://outside.example/)",
    "--accent": "#123; background:url(https://outside.example/)",
  },
};
const api = () => Reflect.get(window, "RefRef") as unknown as RefRefClient;
const root = () => document.body.lastElementChild!.shadowRoot!;
const trigger = () => root().querySelector<HTMLButtonElement>('[data-testid="refref-widget-trigger"]')!;
const share = (name: string) => root().querySelector<HTMLButtonElement>(`button[aria-label="Share on ${name}"]`)!;
const ok = (body: unknown) => Response.json(body);

beforeAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia = (media) => Object.assign(new EventTarget(), { media, matches: false }) as MediaQueryList;
  // jsdom does not implement constructable sheets or CSS.supports.
  if (typeof CSSStyleSheet.prototype.replaceSync !== "function")
    CSSStyleSheet.prototype.replaceSync = function (css) { this.insertRule(css.split("\n")[0]!); };
  const probe = document.createElement("div");
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") Reflect.set(globalThis, "CSS", {
    ...globalThis.CSS,
    supports(property: string, value: string) {
      probe.style.removeProperty(property);
      probe.style.setProperty(property, value);
      return Boolean(probe.style.getPropertyValue(property));
    },
  });
  Reflect.set(window, "RefRef", [["open"], ["toggle"], ["open"]]);
  // The host queues commands before evaluating the side-effect entry.
  await import("./index");
  expect(api().isOpen).toBe(true);
  expect(api().getConfig().referralLink).toBe("");
  api().close();
});
afterEach(() => {
  act(() => api().close());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
  history.replaceState(null, "", "/");
  document.cookie = "refref-refcode=; max-age=0";
});

it("uses only the flat response, query first and a local participant, even with demo and programId", async () => {
  history.replaceState(null, "", "/?refcode=fresh&apiUrl=https://outside.example#token=other");
  document.cookie = "refref-refcode=old";
  const send = vi.fn().mockResolvedValue(ok({ ...config, showBadge: true }));
  vi.stubGlobal("fetch", send);
  await act(() => api().init({ ...init, demo: true, programId: "ignored" }));
  expect(send).toHaveBeenCalledExactlyOnceWith(`${location.origin}/tracking/v1/widget/init`, {
    method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
    body: JSON.stringify({ productId: "store", refcode: "fresh" }),
  });
  expect(api().getConfig()).toEqual(config);
  expect(trigger().textContent).toBe(config.triggerText);
  expect(trigger().style.top).toBe("24px");
  expect(trigger().style.right).toBe("24px");
  const themed = trigger().parentElement!.style;
  expect(themed.getPropertyValue("--radius")).toBe("0.5rem");
  expect(themed.getPropertyValue("--primary")).toBe("#123456");
  expect(themed.cssText).not.toContain("outside.example");
  act(() => api().push(["setConfig", { position: "top-left", icon: "zap", cssVariables: { "--widget-primary": "#112233" } }]));
  expect(trigger().style.left).toBe("24px");
  expect(themed.getPropertyValue("--primary")).toBe("#112233");
  expect(() => api().setConfig({ cssVariables: { "--radius": "var(--invalid)" } })).toThrow();
  expect(themed.getPropertyValue("--primary")).toBe("#112233");
  expect(() => api().setConfig({ referralLink: "https://outside.example/r/substitute" })).toThrow();
  expect(api().getConfig().referralLink).toBe(config.referralLink);
  // Evaluate the other bundle only once the classic owner is live.
  await import("../widget/index");
  expect(api().getConfig().productName).toBe("Чай");
});

it("respects the live attribution owner on each init even if the URL and cookie are still present", async () => {
  history.replaceState(null, "", "/?refcode=fresh");
  document.cookie = "refref-refcode=stale";
  let code: string | undefined;
  const owner = { getCode: () => code };
  Reflect.set(window, "RefRefAttribution", owner);
  const bodies: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, request: RequestInit) => {
    if (typeof request.body !== "string") throw new TypeError("Expected a JSON request body");
    bodies.push(JSON.parse(request.body));
    return ok(config);
  });
  try {
    for (code of [undefined, "granted", undefined]) await act(() => api().init(init));
    Reflect.set(window, "RefRefAttribution", { capture: vi.fn() });
    await act(() => api().init(init));
    Reflect.deleteProperty(window, "RefRefAttribution");
    await act(() => api().init(init));
    Reflect.set(window, "RefRefAttribution", owner);
    await act(() => api().init(init));
    expect(bodies).toEqual([
      { productId: "store" }, { productId: "store", refcode: "granted" }, { productId: "store" },
      { productId: "store" }, { productId: "store", refcode: "fresh" }, { productId: "store" },
    ]);
  } finally {
    Reflect.deleteProperty(window, "RefRefAttribution");
  }
});

it("opens the classic portal only after asynchronous configuration and keeps queued edits for that init", async () => {
  const request = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(request.promise).mockResolvedValueOnce(ok(config)));
  let first!: Promise<void>;
  await act(async () => {
    first = api().init(init);
    api().push(["setConfig", { triggerText: "Custom" }]);
    api().push(["setConfig", { title: "Local" }]);
    api().push(["open"]);
  });
  expect(document.body.children).toHaveLength(0);
  await act(async () => {
    request.resolve(ok(config));
    await first;
  });
  expect(trigger().textContent).toBe("Custom");
  expect(api().getConfig()).toEqual({ ...config, title: "Local", triggerText: "Custom" });
  const dialog = root().querySelector('[data-refref-portal] [role="dialog"]')!;
  expect(dialog.querySelector("h2")?.textContent).toBe("Local");
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  expect(api().isOpen).toBe(false);
  await act(() => api().init(init));
  expect(api().getConfig()).toEqual(config);
});

async function mountClassic(title: string) {
  const host = document.body.appendChild(document.createElement("div"));
  const shadow = host.attachShadow({ mode: "open" });
  const view = createRoot(shadow);
  const changes: boolean[] = [];
  function Offer() {
    const [open, setOpen] = useState(false);
    return <ClassicPresentation config={{ ...config, title }} isOpen={open} onOpenChange={(value) => {
      changes.push(value);
      setOpen(value);
    }} />;
  }
  await act(async () => view.render(<Offer />));
  const launcher = shadow.querySelector<HTMLButtonElement>('[aria-label="Open referral widget"]')!;
  const portal = shadow.querySelector<HTMLDivElement>("[data-refref-portal]")!;
  return {
    launcher, portal, changes,
    unmount: async () => {
      await act(async () => view.unmount());
      host.remove();
    },
  };
}

it("never issues, copies or shares a historical referral link in the Console preview", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const view = createRoot(host);
  try {
    await act(async () => view.render(<ClassicPresentation preview config={config} isOpen onOpenChange={() => api().close()} />));
    expect(host.querySelector<HTMLInputElement>("input")!.value).toBe("");
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Copy referral link to clipboard"]')!.disabled).toBe(true);
    expect(host.querySelector('button[aria-label^="Share on"]')).toBeNull();
    expect(host.innerHTML).not.toContain(config.referralLink);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("Unsupported style: --bad");
  } finally {
    await act(async () => view.unmount());
    host.remove();
  }
});

it("keeps the surviving classic portal usable through close, Escape and reopen", async () => {
  const first = await mountClassic("First");
  const second = await mountClassic("Second");
  expect(first.portal).not.toBe(second.portal);
  await act(async () => first.launcher.click());
  expect(first.portal.querySelector('[role="dialog"] h2')?.textContent).toBe("First");
  expect(second.portal.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => first.portal.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  expect(first.launcher.getAttribute("aria-expanded")).toBe("false");
  await first.unmount();
  expect(first.portal.isConnected).toBe(false);
  await act(async () => second.launcher.click());
  const dialog = second.portal.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector("h2")?.textContent).toBe("Second");
  await act(async () => {
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
  });
  expect(second.launcher.getAttribute("aria-expanded")).toBe("false");
  await act(async () => second.launcher.click());
  expect(second.portal.querySelector('[role="dialog"] input')?.getAttribute("value")).toBe(config.referralLink);
  await second.unmount();
});

it("opens once per connected classic launcher activation, including repeats and reattachment", async () => {
  const { launcher, portal, changes, unmount } = await mountClassic("Classic");
  const sibling = document.body.appendChild(document.createElement("span"));
  await act(async () => launcher.click());
  await act(async () => launcher.click());
  expect(changes).toEqual([true, true]);
  expect(launcher.getAttribute("aria-expanded")).toBe("true");
  expect(portal.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  await act(async () => portal.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  const parent = launcher.parentElement!;
  launcher.remove();
  launcher.click();
  expect(changes).toEqual([true, true, false]);
  parent.prepend(launcher);
  await act(async () => launcher.click());
  expect(changes).toEqual([true, true, false, true]);
  await unmount();
  launcher.click();
  expect(changes).toEqual([true, true, false, true]);
  sibling.remove();
});

it("ignores a late response and resets local overrides, even when both participants have the same ID", async () => {
  const { promise: delayed, resolve: finish } = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(delayed).mockResolvedValueOnce(ok(config)));
  let first!: Promise<void>;
  await act(async () => {
    first = api().init(init);
    api().push(["open"]);
    expect(api().isOpen).toBe(true);
    api().close();
    await api().init({ ...init, token: "new" });
    finish(ok({ ...config, referralLink: "https://partner.example/r/old" }));
    await first;
  });
  expect(api().isOpen).toBe(false);
  expect(api().getConfig()).toEqual(config);
  await act(async () => trigger().click());
  expect(root().querySelector("input")?.value).toBe(config.referralLink);
  expect(root().querySelector("img")).toBeNull();
  expect(root().textContent).not.toMatch(/Rewards|Powered by/);
  act(() => api().close());
  await act(async () => api().toggle());
  expect(root().querySelector("input")?.value).toBe(config.referralLink);
});

it("shares the enabled channels in their saved order and confirms Instagram only on actual success", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok(config)));
  await act(async () => { await api().init(init); api().open(); });
  expect([...root().querySelectorAll('ul button')].map((button) => button.ariaLabel)).toEqual([
    "Share on Telegram", "Share on Facebook", "Share on Instagram", "Share on LinkedIn", "Share on X", "Share on WhatsApp",
  ]);
  expect(open).not.toHaveBeenCalled();
  expect(writeText).not.toHaveBeenCalled();
  for (const [platform, field, message] of [["Facebook", "quote", "Вместе & Чай"], ["LinkedIn", "summary", "Вместе & Чай"], ["Telegram", "text", "Вместе & Чай"], ["X", "text", "Вместе & Чай"], ["WhatsApp", "text", `Вместе & Чай ${config.referralLink}`]] as const) {
    act(() => share(platform).click());
    const intent = new URL(String(open.mock.lastCall![0]));
    expect(intent.searchParams.get(field)).toBe(message);
    if (platform === "X") {
      expect(intent.origin + intent.pathname).toBe("https://x.com/intent/post");
      expect(intent.searchParams.get("url")).toBe(config.referralLink);
    }
  }
  await act(async () => share("Instagram").click());
  expect(writeText).toHaveBeenCalledWith(`Вместе & Чай ${config.referralLink}`);
  expect(root().querySelector('[role="status"]')?.textContent).toContain("Copied");
  await act(async () => share("Instagram").click());
  expect(root().querySelector('[role="status"]')?.textContent).not.toContain("Copied");
  expect(root().querySelector("textarea")?.value).toBe(`Вместе & Чай ${config.referralLink}`);
  expect(open).toHaveBeenCalledTimes(5);
});

it("retains only the last same-scope classic design after an incomplete success or refusal", async () => {
  for (const bad of [ok({ widgetConfig: config }), ok({ ...config, referralLink: "javascript:alert(1)" }), new Response(null, { status: 401 })]) {
    const send = vi.fn().mockResolvedValueOnce(ok(config)).mockResolvedValueOnce(bad);
    vi.stubGlobal("fetch", send);
    await act(() => api().init(init));
    await act(async () => { await expect(api().init(init)).rejects.toThrow(); });
    expect(api().getConfig()).toEqual({ ...config, referralLink: "" });
    expect(document.body.children).toHaveLength(0);
    expect(send).toHaveBeenCalledTimes(2);
    await expect(api().init({ ...init, apiUrl: undefined })).rejects.toThrow(/apiUrl/);
    expect(api().getConfig()).toEqual(legacyWidgetDefaults);
    expect(send).toHaveBeenCalledTimes(2);
  }
});

it("distinguishes F keys and keeps harmless old values without handing them to CSS", () => {
  expect(legacyWidgetConfigSchema.safeParse({ ...config, position: "edge-left" }).success).toBe(false);
  expect(legacyWidgetConfigSchema.safeParse({ ...config, enabledPlatforms: { twitter: true } }).success).toBe(false);
  for (const [name, value] of [["--background", "#fff"], ["--shadow-opacity", "0.1"], ["--shadow-spread", "-1px"], ["--tracking-normal", "0em"], ["--font-mono", "JetBrains Mono, monospace"], ["--shadow-lg", "0px 4px 8px -1px hsl(0 0% 0% / 0.10), 0px 4px 6px -2px hsl(0 0% 0% / 0.10)"]] as const)
    expect(validClassicVariable(name, value), name).toBe(true);
  for (const [name, value] of [["--unknown", "#fff"], ["--primary", "rgb(foo)"], ["--shadow-opacity", "1.1"], ["--shadow-opacity", "NaN"], ["--radius", "8vh"], ["--shadow", "1px 2px var(--a)"], ["--font-sans", "A; @import 'hack'"], ["--font-sans", "u\\rl(hack)"], ["--accent", "#fff; color:red"], ["--primary", "url(https://outside.example)"]] as const)
    expect(validClassicVariable(name, value), name).toBe(false);
});

it("returns the ready classic push result, including a refused initialization", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(ok(config)).mockResolvedValueOnce(new Response(null, { status: 401 })));
  vi.spyOn(console, "error").mockImplementation(() => {});
  await act(async () => {
    await expect(api().push(["init", init])).resolves.toBeUndefined();
  });
  expect(api().push(["getConfig"])).toEqual(config);
  await act(async () => {
    await expect(api().push(["init", init])).rejects.toThrow(/401/);
  });
  expect(api().push(["getConfig"])).toEqual({ ...config, referralLink: "" });
});
