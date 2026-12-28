/// <reference lib="es2024.promise" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("window", { RefRef: [] });
});
afterEach(() => vi.unstubAllGlobals());

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});
const reward = {
  id: "reward",
  date: "2026-10-01T00:00:00.000Z",
  role: "referrer",
  referralId: "referral",
  benefitKind: "cash",
  money: {
    amountMinor: "5000",
    netAmountMinor: "5000",
    currency: "USD",
    currencyExponent: 2,
  },
  discount: null,
  custom: null,
  status: "pending",
};
const summary = {
  referralCount: 1,
  rewardCount: 1,
  earned: [{ currency: "USD", currencyExponent: 2, netAmountMinor: "5000" }],
  latestRewardAt: "2026-10-02T00:00:00.000Z",
};

/** A store after the init of an enrolled participant. */
async function loaded() {
  const { widgetStore } = await import("./store");
  const rewards = await import("./rewards");
  widgetStore.setState({
    token: "token",
    projectId: "project",
    status: "enrolled",
    participantId: "participant",
    apiUrl: "https://api.test",
  });
  return { widgetStore, ...rewards };
}

describe("hasNewReward", () => {
  it("shows the dot only for a Reward newer than the one seen", async () => {
    const { hasNewReward } = await import("./rewards");
    const latestRewardAt = "2026-10-02T00:00:00.000Z";
    expect(hasNewReward({ latestRewardAt: null, seenRewardAt: null })).toBe(
      false,
    );
    expect(hasNewReward({ latestRewardAt, seenRewardAt: null })).toBe(true);
    expect(hasNewReward({ latestRewardAt, seenRewardAt: latestRewardAt })).toBe(
      false,
    );
    expect(
      hasNewReward({
        latestRewardAt,
        seenRewardAt: "2026-10-01T00:00:00.000Z",
      }),
    ).toBe(true);
  });
});

describe("the seen marker", () => {
  it("keeps the newest seen Reward of each participant in localStorage", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    const { widgetStore, markRewardsSeen, readSeenRewardAt } = await loaded();
    widgetStore.setState({ latestRewardAt: summary.latestRewardAt });
    markRewardsSeen();
    expect(storage.get("refref:rewards-seen:project:participant")).toBe(
      summary.latestRewardAt,
    );
    expect(widgetStore.getState().seenRewardAt).toBe(summary.latestRewardAt);
    expect(readSeenRewardAt("project", "participant", null)).toBe(
      summary.latestRewardAt,
    );
  });

  it("shows no dot on a page without storage", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    const { readSeenRewardAt } = await import("./rewards");
    expect(
      readSeenRewardAt("project", "participant", summary.latestRewardAt),
    ).toBe(summary.latestRewardAt);
  });
});

describe("loadActivity", () => {
  it("loads the first page of both lists with the token of init", async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.includes("/referrals")
        ? ok({
            items: [
              {
                id: "referral",
                date: "2026-10-01T00:00:00.000Z",
                label: "Maya R.",
                status: "rewarded",
                rewardCount: 1,
              },
            ],
            nextCursor: "next",
          })
        : ok({ summary, items: [reward], nextCursor: null }),
    );
    vi.stubGlobal("fetch", fetcher);
    const { widgetStore, loadActivity } = await loaded();
    await loadActivity();
    expect(fetcher).toHaveBeenCalledWith("https://api.test/v1/widget/rewards", {
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: { Authorization: "Bearer token" },
    });
    expect(widgetStore.getState()).toMatchObject({
      latestRewardAt: summary.latestRewardAt,
      activity: {
        state: "ready",
        summary,
        referralsCursor: "next",
        rewardsCursor: null,
        rewards: [reward],
      },
    });
  });

  it("refreshes both concurrent reads once, including a late 401 for the original token", async () => {
    for (const late of [false, true]) {
      const { widgetStore, loadActivity } = await loaded();
      const getToken = vi.fn(async () => "rotated");
      widgetStore.setState({ token: "expired", getToken });
      const requests: string[] = [];
      const { promise: retried, resolve: release } = Promise.withResolvers<void>();
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const bearer = new Headers(init.headers).get("authorization")!;
        requests.push(`${new URL(url).pathname}:${bearer}`);
        if (bearer === "Bearer expired") {
          if (late && url.endsWith("/rewards")) await retried;
          return new Response(null, { status: 401 });
        }
        release();
        return ok({ items: [], nextCursor: null, summary: null });
      });
      await loadActivity();
      expect(getToken).toHaveBeenCalledOnce();
      expect(requests).toEqual([
        "/v1/widget/referrals:Bearer expired", "/v1/widget/rewards:Bearer expired",
        "/v1/widget/referrals:Bearer rotated", "/v1/widget/rewards:Bearer rotated",
      ]);
      expect(widgetStore.getState().activity.state).toBe("ready");
    }
  });

  it("does not let pagination revive an ended session or append an already consumed cursor", async () => {
    const { widgetStore, loadMore } = await loaded();
    widgetStore.setState(({ activity }) => ({ activity: { ...activity, rewardsCursor: "first" } }));
    const send = vi.fn().mockResolvedValue(ok({ items: [reward], nextCursor: "next", summary }));
    vi.stubGlobal("fetch", send);
    await Promise.all([loadMore("rewards"), loadMore("rewards")]);
    expect(widgetStore.getState().activity.rewards).toEqual([reward]);
    const getToken = vi.fn(async () => "refreshed");
    widgetStore.setState({ getToken });
    send.mockClear().mockResolvedValue(new Response(null, { status: 401 }));
    await loadMore("rewards");
    expect(widgetStore.getState().activity.state).toBe("ended");
    await loadMore("rewards");
    expect(getToken).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps the loaded lists when a background refresh finishes after pagination ends the session", async () => {
    const { widgetStore, demoActivity, loadActivity, loadMore } = await loaded();
    widgetStore.setState({ activity: { ...demoActivity, rewardsCursor: "more" } });
    const release = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("?cursor=")) return new Response(null, { status: 401 });
      await release.promise;
      return ok({ items: [], nextCursor: null, summary });
    });
    const background = loadActivity();
    await loadMore("rewards");
    release.resolve();
    await background;
    expect(widgetStore.getState()).toMatchObject({
      activity: { state: "ended", rewards: demoActivity.rewards },
      latestRewardAt: null,
    });
  });

  it("does not offer retry when a sibling read failed before a final 401", async () => {
    const { widgetStore, loadActivity } = await loaded();
    vi.stubGlobal("fetch", async (url: string) =>
      new Response(null, { status: url.endsWith("/rewards") ? 401 : 503 }));
    await loadActivity();
    expect(widgetStore.getState().activity.state).toBe("ended");
  });

  it("drops a pending token refresh when a concurrent retry ends the session", async () => {
    const { widgetStore, demoActivity, loadMore } = await loaded();
    const refused = () => new Response(null, { status: 401 });
    const retry = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<string>();
    const requested = Promise.withResolvers<void>();
    const getToken = vi.fn().mockResolvedValueOnce("second").mockImplementation(() => {
      requested.resolve();
      return refresh.promise;
    });
    widgetStore.setState({
      getToken, activity: { ...demoActivity, referralsCursor: "friends", rewardsCursor: "more" },
    });
    const send = vi.fn().mockResolvedValueOnce(refused()).mockImplementationOnce(() => {
      started.resolve();
      return retry.promise;
    }).mockResolvedValue(refused());
    vi.stubGlobal("fetch", send);
    const first = loadMore("rewards");
    await started.promise;
    const second = loadMore("referrals");
    await requested.promise;
    retry.resolve(refused());
    await first;
    refresh.resolve("third");
    await second;
    expect(widgetStore.getState().activity.state).toBe("ended");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("does not follow a pagination redirect or append its response", async () => {
    const { widgetStore, loadMore } = await loaded();
    widgetStore.setState(({ activity }) => ({ activity: { ...activity, rewardsCursor: "p/2" } }));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 307 }));
    vi.stubGlobal("fetch", send);
    try {
      await loadMore("rewards");
      expect(send).toHaveBeenCalledExactlyOnceWith("https://api.test/v1/widget/rewards?cursor=p%2F2", {
        headers: { Authorization: "Bearer token" },
        credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      });
      expect(widgetStore.getState().activity.rewardsCursor).toBe("p/2");
    } finally {
      log.mockRestore();
    }
  });

  it("says the session ended when the API refuses the token for good", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })),
    );
    const { widgetStore, loadActivity } = await loaded();
    await loadActivity();
    expect(widgetStore.getState().activity.state).toBe("ended");
    log.mockRestore();
  });

  it("offers a retry after another failure", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })),
    );
    const { widgetStore, loadActivity } = await loaded();
    await loadActivity();
    expect(widgetStore.getState().activity.state).toBe("error");
    log.mockRestore();
  });
});

it("shares an in-flight refresh when the Rewards tab reopens with stale rows", async () => {
  const { widgetStore, demoActivity, loadActivity, refreshActivity } = await loaded();
  widgetStore.setState({ activity: { ...demoActivity, loadedAt: Date.now() - 61_000 } });
  const gates = Promise.withResolvers<void>();
  const fetcher = vi.fn(async () => {
    await gates.promise;
    return ok({ items: [], nextCursor: null, summary: null });
  });
  vi.stubGlobal("fetch", fetcher);
  const refresh = loadActivity();
  refreshActivity();
  expect(widgetStore.getState().activity.rewards).toEqual(demoActivity.rewards);
  gates.resolve();
  await refresh;
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(widgetStore.getState().activity.rewards).toEqual([]);
});

it("ignores an older retry's 401 after another read installed a working token", async () => {
  const { widgetStore, loadMore, loadActivity } = await loaded();
  const older = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const getToken = vi.fn().mockResolvedValueOnce("second").mockResolvedValueOnce("third");
  widgetStore.setState(({ activity }) => ({ getToken, activity: { ...activity, rewardsCursor: "next" } }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const bearer = new Headers(init.headers).get("authorization");
    if (bearer === "Bearer second" && url.includes("?cursor=")) {
      started.resolve();
      return older.promise;
    }
    return bearer === "Bearer third" ? ok({ items: [], nextCursor: null, summary }) : new Response(null, { status: 401 });
  });
  const page = loadMore("rewards");
  await started.promise;
  await loadActivity();
  expect(widgetStore.getState()).toMatchObject({ token: "third", activity: { state: "ready" } });
  older.resolve(new Response(null, { status: 401 }));
  await page;
  expect(widgetStore.getState().activity).toMatchObject({ state: "ready", summary });
});
