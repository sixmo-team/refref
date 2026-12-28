import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultWidgetConfig } from "@refref/types";

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("window", { RefRef: [] });
  vi.stubEnv("VITE_REFREF_API_ENDPOINT", "https://api.test");
  // A refused init logs its error.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const mount = {} as HTMLElement;

const enrolled = {
  widgetConfig: {
    ...defaultWidgetConfig,
    referralLink: "https://refer.test/code",
    referralCode: "code",
  },
  brand: {
    name: "Acme",
    logoUrl: null,
    logoDarkUrl: null,
    iconUrl: null,
    color: null,
  },
  status: "enrolled",
  projectId: "project",
  participantId: "participant",
  enrollmentId: "enrollment",
  programId: "program",
  showBranding: true,
  offer: { referrer: [], referee: [] },
  latestRewardAt: null,
  referralLinks: [
    { refCodeId: "code-id", refCode: "code", url: "https://refer.test/code" },
  ],
};

const json = (status: number, body: unknown) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body });
const refused = () =>
  json(401, { error: { code: "AUTH_REQUIRED", message: "Token expired" } });

/**
 * Stubs fetch: init answers with `init` for each Bearer token, the other
 * Widget reads answer empty.
 */
function stubApi(init: (token: string) => ReturnType<typeof json>) {
  const fetcher = vi.fn(
    (url: string, request?: { headers?: Record<string, string> }) => {
      const token = (request?.headers?.Authorization ?? "").replace(
        "Bearer ",
        "",
      );
      if (url === "https://api.test/v1/widget/init") return init(token);
      if (url.includes("/v1/widget/referrals"))
        return json(200, { items: [], nextCursor: null });
      return json(200, { summary: null, items: [], nextCursor: null });
    },
  );
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

/** The init tokens in the order that the page sent them. */
const initTokens = (fetcher: ReturnType<typeof stubApi>) =>
  fetcher.mock.calls
    .filter(([url]) => url.endsWith("/v1/widget/init"))
    .map(([, request]) => request?.headers?.Authorization);

async function load(token?: string) {
  const { widgetStore } = await import("@/lib/store");
  widgetStore.setState({ token });
  const { startWidget } = await import("./session");
  return { startWidget, widgetStore };
}

describe("the start of the app page", () => {
  it("starts with the token of the fragment", async () => {
    vi.stubGlobal("URL", Object.defineProperty(class extends URL {}, "canParse", { value: undefined }));
    const fetcher = stubApi(() => json(200, enrolled));
    const { startWidget, widgetStore } = await load("fragment.jwt");
    const share = vi.fn();
    widgetStore.setState({ app: { share } });
    await expect(startWidget(undefined, mount)).resolves.toBe("ready");
    expect(initTokens(fetcher)).toEqual(["Bearer fragment.jwt"]);
    expect(widgetStore.getState().app?.share).toBe(share);
    expect(widgetStore.getState()).toMatchObject({
      initialized: true,
      status: "enrolled",
      mount,
    });
  });

  it("asks the app for a token when the URL has none", async () => {
    const fetcher = stubApi(() => json(200, enrolled));
    const { startWidget } = await load();
    const getToken = vi.fn(() => Promise.resolve("app.jwt"));
    await expect(startWidget(getToken, mount)).resolves.toBe("ready");
    expect(getToken).toHaveBeenCalledOnce();
    expect(initTokens(fetcher)).toEqual(["Bearer app.jwt"]);
  });

  it("ends the session without a token and without a bridge", async () => {
    const fetcher = stubApi(() => json(200, enrolled));
    const { startWidget } = await load();
    await expect(startWidget(undefined, mount)).resolves.toBe("ended");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("shows an error when the app does not answer a token request, and a retry asks again", async () => {
    const fetcher = stubApi(() => json(200, enrolled));
    const { startWidget } = await load();
    const getToken = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("no Widget token"))
      .mockResolvedValue("app.jwt");
    await expect(startWidget(getToken, mount)).resolves.toBe("error");
    await expect(startWidget(getToken, mount)).resolves.toBe("ready");
    expect(initTokens(fetcher)).toEqual(["Bearer app.jwt"]);
  });

  it("shows an error when the token request after a 401 fails, and a retry gets a new token", async () => {
    const fetcher = stubApi((token) =>
      token === "fresh.jwt" ? json(200, enrolled) : refused(),
    );
    const { startWidget } = await load("expired.jwt");
    const getToken = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("no Widget token"))
      .mockResolvedValue("fresh.jwt");
    await expect(startWidget(getToken, mount)).resolves.toBe("error");
    await expect(startWidget(getToken, mount)).resolves.toBe("ready");
    expect(initTokens(fetcher)).toEqual([
      "Bearer expired.jwt",
      "Bearer expired.jwt",
      "Bearer fresh.jwt",
    ]);
  });

  it("gets a new token from the app after a 401 and keeps it", async () => {
    const fetcher = stubApi((token) =>
      token === "fresh.jwt" ? json(200, enrolled) : refused(),
    );
    const { startWidget, widgetStore } = await load("expired.jwt");
    const getToken = vi.fn(() => Promise.resolve("fresh.jwt"));
    await expect(startWidget(getToken, mount)).resolves.toBe("ready");
    expect(initTokens(fetcher)).toEqual([
      "Bearer expired.jwt",
      "Bearer fresh.jwt",
    ]);
    expect(widgetStore.getState().token).toBe("fresh.jwt");
  });

  it("ends the session when the API refuses the token, also a new one", async () => {
    stubApi(() => refused());
    const { startWidget } = await load("expired.jwt");
    await expect(startWidget(undefined, mount)).resolves.toBe("ended");
    const getToken = () => Promise.resolve("also-expired.jwt");
    await expect(startWidget(getToken, mount)).resolves.toBe("ended");
  });

  it("shows an error for another failure, and a retry uses the newest token", async () => {
    let down = true;
    const fetcher = stubApi((token) => {
      if (token !== "fresh.jwt") return refused();
      return down
        ? json(503, { error: { code: "UNAVAILABLE", message: "Down" } })
        : json(200, enrolled);
    });
    const { startWidget } = await load("expired.jwt");
    const getToken = () => Promise.resolve("fresh.jwt");
    await expect(startWidget(getToken, mount)).resolves.toBe("error");
    down = false;
    await expect(startWidget(getToken, mount)).resolves.toBe("ready");
    expect(initTokens(fetcher)).toEqual([
      "Bearer expired.jwt",
      "Bearer fresh.jwt",
      "Bearer fresh.jwt",
    ]);
  });

  it("shows an error when the API cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))),
    );
    const { startWidget } = await load("fragment.jwt");
    await expect(startWidget(undefined, mount)).resolves.toBe("error");
  });
});

it("preserves queued theme and launcher edits only for the in-flight authenticated init", async () => {
  stubApi(() => json(200, {
    ...enrolled,
    widgetConfig: {
      ...enrolled.widgetConfig,
      launcher: { ...defaultWidgetConfig.launcher, icon: "star" },
      theme: { ...defaultWidgetConfig.theme, radius: 22 },
      showRefereeNames: false,
    },
  }));
  const { startWidget, widgetStore } = await load("first.jwt");
  const ready = startWidget(undefined, mount);
  window.RefRef.push(["setConfig", { launcher: { text: "Tea" }, theme: { mode: "dark" } }]);
  window.RefRef.push(["setConfig", { launcher: { position: "edge-left" } }]);
  window.RefRef.push(["setConfig", { launcher: { position: undefined }, theme: { radius: undefined },
    share: { platforms: undefined }, showRefereeNames: undefined }]);
  await expect(ready).resolves.toBe("ready");
  expect(widgetStore.getState().config).toMatchObject({
    launcher: { text: "Tea", position: "edge-left", icon: "star" },
    theme: { mode: "dark", radius: 22 },
    share: { platforms: enrolled.widgetConfig.share.platforms },
    showRefereeNames: false,
    referralLink: "https://refer.test/code",
  });
  await startWidget(undefined, mount);
  expect(widgetStore.getState().config.launcher).toMatchObject({ text: "", icon: "star" });
});

it("keeps history read-only when the page reapplies an old config", async () => {
  stubApi(() => json(200, {
    status: "not_enrolled", projectId: "project", participantId: "former", referralLinks: [],
    history: {
      programId: "program", widgetConfig: defaultWidgetConfig,
      brand: enrolled.brand, showBranding: false, latestRewardAt: null,
    },
  }));
  const { startWidget, widgetStore } = await load("former.jwt");
  await startWidget(undefined, mount);
  window.RefRef.push(["setConfig", { ...enrolled.widgetConfig, title: "History" }]);
  expect(widgetStore.getState().config).toMatchObject({ title: "History", referralLink: "" });
  expect(widgetStore.getState().config.referralCode).toBeUndefined();
});
