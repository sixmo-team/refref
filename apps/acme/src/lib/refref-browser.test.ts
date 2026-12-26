import { afterEach, expect, it, vi } from "vitest";
import { captureSettled, captureSignup, loadSession, purchasePlan } from "./refref-browser";
import { refrefConfig } from "./refref-config";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("keeps the landing script, widget and capture endpoint on the local demo", () => {
  vi.stubEnv("NEXT_PUBLIC_REFREF_ASSETS_URL", "https://foreign.test");
  vi.stubEnv("NEXT_PUBLIC_REFREF_API_URL", "http://localhost:3001.foreign.test");
  expect(() => refrefConfig.widgetScriptUrl).toThrow("demo origin");
  expect(() => refrefConfig.attributionScriptUrl).toThrow("demo origin");
  expect(() => refrefConfig.apiUrl).toThrow("demo origin");
});

it("loads attribution only for an accepted handoff and still allows signup on a failed script", async () => {
  const location = new URL("http://localhost:3003/signup?refref_handoff=valid");
  vi.stubGlobal("window", { location });
  const script = { dataset: {}, onerror: () => {}, remove: vi.fn() };
  vi.stubGlobal("document", {
    cookie: "", createElement: () => script,
    head: { append: () => script.onerror() },
  });
  expect(await captureSignup(true)).toBe(false);
  expect(script).toMatchObject({
    src: "http://localhost:3005/scripts/attribution.js", referrerPolicy: "no-referrer",
    dataset: { apiUrl: "http://localhost:3001", mobile: "off", cookieDomain: "" },
  });
  expect(script.remove).toHaveBeenCalledOnce();
});

it("waits for the landing script's capture", async () => {
  let release!: () => void;
  vi.stubGlobal("window", {
    location: { search: "" },
    RefRefAttribution: {
      capture: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    },
  });
  let settled = false;
  const pending = captureSettled().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  release();
  await pending;
  expect(settled).toBe(true);
});

it("stops waiting after the time limit, and does not wait for a script that has not loaded", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    location: { search: "?refref_handoff=pending" },
    RefRefAttribution: { capture: () => new Promise<void>(() => {}) },
  });
  const pending = captureSettled(3_000);
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(pending).resolves.toBe(false);
  vi.stubGlobal("window", { location: { search: "?refref_handoff=pending" } });
  await expect(captureSettled()).resolves.toBe(false);
  vi.stubGlobal("window", { location: { search: "" } });
  await expect(captureSettled()).resolves.toBe(true);
});

it("does not identify a stale handle if capture fails or leaves a handoff", async () => {
  const location = { search: "?refref_handoff=pending" };
  const capture = vi.fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(undefined);
  vi.stubGlobal("window", { location, RefRefAttribution: { capture } });
  await expect(captureSettled()).resolves.toBe(false);
  await expect(captureSettled()).resolves.toBe(false);
  location.search = "";
  await expect(captureSettled()).resolves.toBe(true);
});

it("declining a referral never loads attribution and discards the handoff and cookie", async () => {
  const location = new URL("http://localhost:3003/signup?refref_handoff=unused&tab=shop");
  const history = { replaceState: (_state: unknown, _title: string, url: URL) => { location.href = url.href; } };
  const doc = { cookie: "refref_handle=previous" };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { location, history });
  expect(await captureSignup(false)).toBe(false);
  expect(location.search).toBe("?tab=shop");
  expect(doc.cookie).toMatch(/^refref_handle=;.*Max-Age=0/);
});

it("a refused handoff cannot reuse the previous browser's handle", async () => {
  const location = new URL("http://localhost:3003/signup?refref_handoff=expired");
  const doc = { cookie: "refref_handle=previous" };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { location, RefRefAttribution: {
    capture: async () => { location.search = ""; },
  } });
  await captureSignup(true);
  expect(doc.cookie).toMatch(/^refref_handle=;.*Max-Age=0/);
});

it("retires the old document and its Widget token requests on Back", async () => {
  const page = Object.assign(new EventTarget(), {
    location: { reload: vi.fn() },
  });
  const body = { hidden: false };
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { body });
  vi.stubGlobal("fetch", async () =>
    Response.json({ user: { id: "buyer" }, storageBonusMb: 0 }),
  );
  const ready = Promise.withResolvers<AbortSignal>();
  const cleanup = loadSession(({ signal }) => ready.resolve(signal));
  const signal = await ready.promise;
  page.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
  expect(signal.aborted).toBe(true);
  expect(body.hidden).toBe(true);
  page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  expect(page.location.reload).toHaveBeenCalledOnce();
  cleanup();
});

it("reuses the invoice request until confirmed, including a lost or malformed reply", async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  const sent: { planId: string; requestId: string }[] = [];
  vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body)) as (typeof sent)[number];
    sent.push(body);
    if (sent.length === 1) throw new Error("offline");
    if (sent.length === 2) return new Response(null, { status: 503 });
    if (sent.length === 3) return Response.json({ success: true });
    return Response.json({
      success: true,
      invoiceId: `acme-invoice:${body.requestId}`,
      eventId: "event",
      amountMinor: "2999",
      currency: "USD",
    });
  });
  for (let i = 0; i < 3; i++)
    await expect(purchasePlan("first", "pro")).rejects.toThrow();
  await purchasePlan("second", "pro");
  await purchasePlan("first", "pro");
  await purchasePlan("first", "pro");
  expect(sent[0]).toEqual({ planId: "pro", requestId: expect.any(String) });
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[2]).toEqual(sent[0]);
  expect(sent[3]?.requestId).not.toBe(sent[0]?.requestId);
  expect(sent[4]).toEqual(sent[0]);
  expect(sent[5]?.requestId).not.toBe(sent[0]?.requestId);
});
