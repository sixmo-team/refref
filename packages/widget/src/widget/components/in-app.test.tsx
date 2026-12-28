// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultWidgetConfig, type WidgetConfigType } from "@refref/types";
import { ReferralWidgetPanel } from "@refref/ui/components/referral-widget/referral-widget-panel";
import { ReferralWidgetRewards } from "@refref/ui/components/referral-widget/referral-widget-rewards";
import { ShareButtons } from "@refref/ui/components/referral-widget/share-buttons";
import type { WidgetInApp } from "@refref/ui/lib/widget-app";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

/**
 * The option of the shared Widget components for the app page of a WebView:
 * links navigate the page, and the share sheet shows at every width when
 * `navigator.share` or the app's bridge exists. Without the option (the web
 * Widget and the Console preview) nothing changes.
 */

const link = "https://refer.test/k7m2";
const config: WidgetConfigType = {
  ...defaultWidgetConfig,
  shareMessage: "Join me on {productName}",
  share: { platforms: ["whatsapp", "sms"], iconStyle: "mono" },
  referralLink: link,
  referralCode: "k7m2",
  termsUrl: "https://acme.test/terms",
};
const brand = {
  name: "Acme",
  logoUrl: null,
  logoDarkUrl: null,
  iconUrl: null,
  color: null,
};

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(navigator, "share");
  vi.restoreAllMocks();
});

/** Gives the browser the Web Share API. */
function withWebShare() {
  const share = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, "share", {
    value: share,
    configurable: true,
  });
  return share;
}

const showButtons = (props: Partial<ComponentProps<typeof ShareButtons>>) =>
  act(() =>
    root.render(
      <ShareButtons
        config={config}
        productName="Acme"
        link={link}
        phone={false}
        {...props}
      />,
    ),
  );

const sheetButton = () =>
  host.querySelector<HTMLButtonElement>('button[aria-label="Share…"]');

describe("the share-sheet button", () => {
  it("shows on the web only on a phone with the Web Share API", () => {
    const share = withWebShare();
    showButtons({ phone: false });
    expect(sheetButton()).toBeNull();
    showButtons({ phone: true });
    act(() => sheetButton()?.click());
    expect(share).toHaveBeenCalledWith({ text: "Join me on Acme", url: link });
  });

  it("shows in the app page at every width, with the Web Share API first", () => {
    const share = withWebShare();
    const app = { share: vi.fn() };
    showButtons({ phone: false, app });
    act(() => sheetButton()?.click());
    expect(share).toHaveBeenCalledOnce();
    expect(app.share).not.toHaveBeenCalled();
  });

  it("uses the app's share sheet through the bridge without the Web Share API", () => {
    const app = { share: vi.fn() };
    showButtons({ phone: false, app });
    act(() => sheetButton()?.click());
    expect(app.share).toHaveBeenCalledWith({
      text: "Join me on Acme",
      url: link,
    });
    // A Program that shares a code sends the message with the code only.
    showButtons({ phone: false, app, link: "", code: "K7M2" });
    act(() => sheetButton()?.click());
    expect(app.share).toHaveBeenLastCalledWith({
      text: "Join me on Acme Use my code K7M2 when you sign up.",
    });
  });

  it("does not show without the Web Share API and without a bridge", () => {
    showButtons({ phone: true });
    expect(sheetButton()).toBeNull();
    showButtons({ phone: false, app: {} });
    expect(sheetButton()).toBeNull();
  });
});

describe("the links that leave the Widget", () => {
  const press = (name: string) =>
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          `button[aria-label="Share on ${name}"]`,
        )
        ?.click(),
    );

  it("open an HTTPS share target in a new window on the web", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    showButtons({ phone: true });
    press("WhatsApp");
    expect(open).toHaveBeenCalledWith(
      `https://wa.me/?text=${encodeURIComponent(`Join me on Acme ${link}`)}`,
      "_blank",
      "noopener,noreferrer,width=600,height=560",
    );
    // sms: navigates the page, as before.
    open.mockClear();
    press("SMS");
    expect(open).not.toHaveBeenCalled();
  });

  it("navigate the app page itself, with no new window", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    showButtons({ phone: true, app: {} });
    press("WhatsApp");
    press("SMS");
    expect(open).not.toHaveBeenCalled();
  });

  const showPanel = (app?: WidgetInApp) =>
    act(() =>
      root.render(
        <ReferralWidgetPanel
          config={config}
          brand={brand}
          showBranding
          app={app}
        />,
      ),
    );
  const anchor = (text: string) =>
    [...host.querySelectorAll("a")].find((a) => a.textContent === text);
  const openHelp = () =>
    act(() =>
      host
        .querySelector<HTMLButtonElement>('button[aria-label="How it works"]')
        ?.click(),
    );

  it("allows only assets of the installation, independently of badge visibility", () => {
    vi.stubGlobal("URL", Object.defineProperty(class extends URL {}, "canParse", { value: undefined }));
    const logo = "https://assets.test/logo.svg";
    const draw = (logoUrl: string) => act(() => root.render(
      <ReferralWidgetPanel config={config} showBranding={false} dark brand={{
        ...brand, logoUrl, logoDarkUrl: "https://other.test/logo.svg", iconUrl: "https://other.test/icon.png",
      }} />,
    ));
    try {
      vi.stubEnv("VITE_ASSETS_URL", undefined);
      draw(logo);
      expect(host.querySelector("img")).toBeNull();
      vi.stubEnv("VITE_ASSETS_URL", "https://assets.test");
      draw("https://assets.test@other.test/logo.svg");
      expect(host.querySelector("img")).toBeNull();
      expect(host.textContent).toContain("Acme");
      draw(logo);
      expect(host.querySelector("img")?.src).toBe(logo);
      expect(host.querySelector("img")?.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(anchor("Powered by RefRef")).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("does not confirm a copy of the old link after a live configuration change", async () => {
    const write = Promise.withResolvers<void>();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: () => write.promise },
    });
    try {
      showPanel();
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="Copy link"]')!.click());
      act(() => root.render(
        <ReferralWidgetPanel config={{ ...config, referralLink: "https://refer.test/new" }} brand={brand} showBranding />,
      ));
      await act(async () => write.resolve());
      expect(host.querySelector("input")?.value).toBe("https://refer.test/new");
      expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe("");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("give the badge and the terms link a new tab on the web", () => {
    showPanel();
    expect(anchor("Powered by RefRef")?.target).toBe("_blank");
    openHelp();
    expect(anchor("Program terms")?.target).toBe("_blank");
  });

  it("give the badge and the terms link no target in the app page", () => {
    showPanel({});
    expect(anchor("Powered by RefRef")?.hasAttribute("target")).toBe(false);
    openHelp();
    const terms = anchor("Program terms");
    expect(terms?.href).toBe("https://acme.test/terms");
    expect(terms?.hasAttribute("target")).toBe(false);
  });
});

describe("the session-ended notice of the Rewards tab", () => {
  const showEnded = (app?: WidgetInApp) =>
    act(() =>
      root.render(
        <ReferralWidgetRewards
          state="ended"
          summary={null}
          referrals={[]}
          rewards={[]}
          app={app}
        />,
      ),
    );

  it("keeps the loaded referrals but offers no unusable pagination after expiry", () => {
    act(() => root.render(
      <ReferralWidgetRewards
        state="ended"
        summary={null}
        referrals={[{ id: "one", label: "Sam", date: "2026-01-01T00:00:00Z", status: "joined", rewardCount: 0 }]}
        rewards={[]}
        onMoreReferrals={vi.fn()}
      />,
    ));
    expect(host.textContent).toContain("Sam");
    expect(host.textContent).not.toContain("Show more");
  });

  it("asks the web page to reload, and the app to open the screen again", () => {
    showEnded();
    expect(host.textContent).toContain(
      "Your session ended. Reload the page to see new rewards.",
    );
    showEnded({});
    expect(host.textContent).toContain(
      "Your session ended. Close this screen and open it again to see new rewards.",
    );
    expect(host.textContent).not.toContain("Reload");
  });
});

it("inserts the literal project name in every placeholder shared through the bridge", () => {
  const share = vi.fn();
  showButtons({
    app: { share }, productName: "$& Co",
    config: { ...config, shareMessage: "{productName} | {productName}" },
  });
  act(() => sheetButton()!.click());
  expect(share).toHaveBeenCalledWith({ text: "$& Co | $& Co", url: link });
});

it("offers retry without hiding existing rewards after a refresh fails", () => {
  const retry = vi.fn();
  act(() => root.render(
    <ReferralWidgetRewards
      state="error"
      summary={null}
      referrals={[{ id: "one", label: "Sam", date: "2026-01-01T00:00:00Z", status: "rewarded", rewardCount: 1 }]}
      rewards={[]}
      onRetry={retry}
    />,
  ));
  expect(host.textContent).toContain("Sam");
  expect(host.textContent).toContain("Try again");
  act(() => host.querySelector<HTMLButtonElement>('[role="status"] button')!.click());
  expect(retry).toHaveBeenCalledOnce();
});
