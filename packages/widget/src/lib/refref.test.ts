/// <reference lib="es2024.promise" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultWidgetConfig } from "@refref/types";

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("window", { RefRef: [] });
});
afterEach(() => vi.unstubAllGlobals());

/**
 * Stubs fetch, with the first pages of the Rewards tab answered empty: the
 * init of a participant with a Program loads them.
 */
const stubFetch = (fetcher: (url: string, init?: unknown) => unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: unknown) => {
      if (url.includes("/v1/widget/referrals"))
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ items: [], nextCursor: null }),
        });
      if (url.includes("/v1/widget/rewards"))
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ summary: null, items: [], nextCursor: null }),
        });
      return fetcher(url, init);
    }),
  );

describe("Widget canonical enrollment", () => {
  it("shares only the authenticated enrollment's canonical link", async () => {
    stubFetch(
      vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          widgetConfig: {
            ...defaultWidgetConfig,
            title: "Give $20, get $20",
            referralLink: "https://refer.test/code",
            referralCode: "code",
          },
          brand: {
            name: "Acme",
            logoUrl: null,
            logoDarkUrl: null,
            iconUrl: null,
            color: "#0e7490",
          },
          status: "enrolled",
          projectId: "project",
          participantId: "participant",
          enrollmentId: "enrollment",
          programId: "program",
          showBranding: false,
          offer: { referrer: [], referee: [] },
          latestRewardAt: null,
          referralLinks: [
            {
              refCodeId: "code-id",
              refCode: "code",
              url: "https://refer.test/code",
            },
          ],
        }),
      }),
    );
    const api = (await import("./refref")).initRefRef();
    await api.init({
      token: "backend-token",
      apiUrl: "https://api.test",
    });
    // The token names the Program and its Project: init sends no body.
    expect(fetch).toHaveBeenCalledWith("https://api.test/v1/widget/init", {
      method: "POST",
      redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
      headers: { Authorization: "Bearer backend-token" },
    });
    expect(api.getConfig()).toMatchObject({
      title: "Give $20, get $20",
      referralLink: "https://refer.test/code",
    });
    const { widgetStore } = await import("./store");
    expect(widgetStore.getState()).toMatchObject({
      projectId: "project",
      participantId: "participant",
      status: "enrolled",
      // The Program turned "Powered by RefRef" off.
      showBranding: false,
    });
  });

  it("accepts minimal not_enrolled responses and clears the prior account's sharing link", async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: "not_enrolled",
        projectId: "project",
        participantId: "another-participant",
        referralLinks: [],
        history: null,
      }),
    });
    stubFetch(fetcher);
    const api = (await import("./refref")).initRefRef();
    api.setConfig({ referralLink: "https://refer.test/previous-account" });
    await api.init({
      token: "backend-token",
      apiUrl: "https://api.test",
    });
    expect(api.getConfig().referralLink).toBe("");
    const { widgetStore } = await import("./store");
    expect(widgetStore.getState()).toMatchObject({
      initialized: true,
      participantId: "another-participant",
      status: "not_enrolled",
      referralLinks: {},
    });
  });

  it("gets a new token when the API refuses the token of init", async () => {
    const getToken = vi.fn().mockResolvedValue("fresh-token");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({
          error: {
            code: "AUTH_REQUIRED",
            message: "Invalid or expired token",
            requestId: "req_widgettest",
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: "not_enrolled",
          projectId: "project",
          participantId: "participant",
          referralLinks: [],
          history: null,
        }),
      });
    stubFetch(fetcher);
    const api = (await import("./refref")).initRefRef();
    await api.init({
      token: "expired-token",
      getToken,
      apiUrl: "https://api.test",
    });
    expect(getToken).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenLastCalledWith(
      "https://api.test/v1/widget/init",
      expect.objectContaining({
        redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
        headers: { Authorization: "Bearer fresh-token" },
      }),
    );
    const { widgetStore } = await import("./store");
    expect(widgetStore.getState()).toMatchObject({
      initialized: true,
      token: "fresh-token",
      status: "not_enrolled",
    });
  });

  it("won't send native credentials to a classic base, consume classic init or log raw errors", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const send = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    stubFetch(send);
    // Evaluate the browser entry after installing a fresh document global.
    const api = (await import("./refref")).initRefRef();
    const params = { token: "native", apiUrl: "https://api.test" };
    const wrong = { ...params, participantId: "p", productId: "store" };
    try {
      await expect(api.init(wrong)).rejects.toThrow();
      await expect(api.init({ ...params, apiUrl: "https://partner.test/tracking" })).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      const getToken = vi.fn().mockRejectedValue(new Error("DO-NOT-LOG"));
      await expect(api.init({ ...params, getToken })).rejects.toThrow();
      expect(getToken).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(log.mock.calls.flat().map(String).join(" ")).not.toContain("DO-NOT-LOG");
    } finally {
      log.mockRestore();
    }
  });

  it("clears the previous link immediately and drops an expired session before any refresh", async () => {
    const pending = Promise.withResolvers<Response>();
    const getToken = vi.fn().mockResolvedValue("old-refresh");
    stubFetch(() => pending.promise);
    // Each run needs the proxy bound to this test's window.
    const api = (await import("./refref")).initRefRef();
    await api.init({ token: "first", demo: true });
    const first = api.init({ token: "stale", apiUrl: "https://api.test", getToken });
    expect(api.getConfig().referralLink).toBe("");
    await api.init({ token: "second", demo: true });
    pending.resolve(new Response(null, { status: 401 }));
    await first;
    expect(getToken).not.toHaveBeenCalled();
    expect(api.getConfig().referralLink).toBe("https://example.com/r/demo");
  });

  it("does not carry branding or a page trigger from the old session into demo", async () => {
    // Each run loads its own window proxy and matching session store.
    const api = (await import("./refref")).initRefRef();
    const { widgetStore } = await import("./store");
    widgetStore.setState({ showBranding: false, anchor: {} as Element });
    await api.init({ token: "demo", demo: true });
    expect(widgetStore.getState()).toMatchObject({ showBranding: true, anchor: null });
  });

  it("never treats a local classic design as a Core launcher", async () => {
    // The test loads the module after resetModules installs this test's proxy.
    const api = (await import("./refref")).initRefRef();
    await api.init({ token: "native", demo: true });
    const extra = { classic: true, title: "Sample", position: "top-left" };
    api.setConfig(extra);
    expect(api.getConfig()).not.toHaveProperty("classic");
    expect(api.getConfig().title).toBe("Sample");
  });

  it("reports the message of an API error envelope", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    stubFetch(
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({
          error: {
            code: "INVALID_REQUEST",
            message: "The Widget shows only a referral Program.",
            requestId: "req_widgettest",
          },
        }),
      }),
    );
    const api = (await import("./refref")).initRefRef();
    await expect(
      api.init({
        token: "backend-token",
        apiUrl: "https://api.test",
      }),
    ).rejects.toThrow("The Widget shows only a referral Program.");
    log.mockRestore();
  });
});

describe("window.RefRef", () => {
  type RefRefProxy = Exclude<Window["RefRef"], unknown[]>;
  const refRef = () => window.RefRef as RefRefProxy;
  const initParams = {
    token: "backend-token",
    apiUrl: "https://api.test",
  };

  it("drains native init and open after an invalid launcher patch but rejects direct invalid edits", async () => {
    const invalid = { launcher: { text: "x".repeat(41) } };
    window.RefRef.push(["setConfig", invalid]);
    window.RefRef.push(["init", { token: "demo", demo: true }]);
    window.RefRef.push(["open"]);
    // The entry reads the preloaded window queue at module evaluation.
    const api = (await import("./refref")).initRefRef();
    expect(api.getConfig().referralLink).toBe("https://example.com/r/demo");
    expect(api.isOpen).toBe(true);
    refRef().push(["setConfig", { launcher: { position: "edge-left" } }]);
    refRef().push(["setConfig", { launcher: { position: "top-left" } }]);
    refRef().push(["setConfig", { launcher: { text: "Invite" } }]);
    expect(() => refRef().setConfig(invalid)).toThrow();
    expect(api.getConfig().launcher).toMatchObject({ text: "Invite", position: "edge-left" });
  });

  it("reads isOpen as the open state before and after init", async () => {
    const { initRefRef } = await import("./refref");
    expect(refRef().isOpen).toBe(false);
    initRefRef();
    expect(refRef().isOpen).toBe(false);
    refRef().open();
    expect(refRef().isOpen).toBe(true);
    // After init, a property that is not a command gives no queuing function.
    expect(Reflect.get(refRef(), "then")).toBeUndefined();
  });

  it("runs a method that the page read before the Widget was ready and called after", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("offline"));
    stubFetch(fetcher);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { initRefRef } = await import("./refref");
      // As in `RefRef.init({ token: await widgetToken() })` during page load.
      const init = refRef().init;
      initRefRef();
      // The stubbed API is offline, so init fails after its request.
      await expect(init(initParams)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledWith(
        "https://api.test/v1/widget/init",
        expect.anything(),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("logs a failed queued or pushed init once, without an unhandled rejection", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      stubFetch(vi.fn().mockRejectedValue(new Error("offline")));
      vi.stubGlobal("window", { RefRef: [["init", initParams]] });
      (await import("./refref")).initRefRef();
      refRef().push(["init", initParams]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(log).toHaveBeenCalledTimes(2);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      log.mockRestore();
    }
  });
});

it("does not let a retained demo config change the next account's defaults", async () => {
  // Load after resetModules: each test starts with its own window.RefRef queue.
  const api = (await import("./refref")).initRefRef();
  await api.init({ token: "first", demo: true });
  const saved = api.getConfig();
  saved.launcher.text = "First user's promo";
  await api.init({ token: "second", demo: true });
  expect(api.getConfig().launcher.text).toBe("");
});

it("does not reopen the next floating panel via commands issued in inline mode", async () => {
  // A fresh proxy is needed for each initial queue.
  const api = (await import("./refref")).initRefRef();
  const demo = { token: "demo", demo: true };
  await api.init(demo);
  api.open();
  await api.init({ ...demo, mount: "#card" });
  expect(api.isOpen).toBe(false);
  api.open();
  expect(api.isOpen).toBe(false);
  window.RefRef.push(["toggle"]);
  await api.init(demo);
  expect(api.isOpen).toBe(false);
  api.toggle();
  expect(api.isOpen).toBe(true);
});
