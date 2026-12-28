// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRouteWithContext, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { legacyWidgetDefaults } from "@refref/types";
import { ConsoleAuthClientProvider, ConsoleWorkspaceProvider } from "@refref/ui/hooks/use-console-auth-client";
import { authClient } from "./lib/auth-client";
import { config } from "./lib/config";
import { PartnerEditor } from "./components/programs/partner-editor";

const scope = { projectId: "store", programId: "tea", userId: "owner" };
const initial: ConsoleResponse<"partner.get"> = {
  name: "Tea", programId: "tea", revision: 3, version: 2, status: "active", mode: "classic", templateId: "single-sided",
  currency: "EUR", basis: null, serverTracking: false, rulesEditable: true, period: { startDate: null, endDate: null },
  termsFingerprint: "a".repeat(64), reviewFingerprint: "b".repeat(64),
  rules: [{ id: "cash", origin: "template", name: "Commission", description: null, priority: 100,
    type: "referrer_purchase_reward", isActive: true, config: { schemaVersion: 1, participantType: "referrer", trigger: { event: "purchase" },
      reward: { type: "cash", currency: "EUR", unit: "fixed", amount: 5 } } }],
  brandConfig: { primaryColor: "#112233", landingPageUrl: "https://shop.test/" },
  widgetConfig: { ...legacyWidgetDefaults, position: "top-left", icon: "zap", title: "Чай", triggerText: "Пригласить",
    cssVariables: { "--primary": "#112233", "--radius": "1rem", "--old": "url(https://outside.test)" } },
  rewardConfig: { referrer: { type: "cash", valueType: "fixed", currency: "EUR", value: 5 } },
};
const host = document.createElement("div");
let root: Root, cache: QueryClient;
afterEach(async () => {
  await act(async () => root.unmount());
  cache.clear(); host.remove(); vi.unstubAllGlobals();
});
const field = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!;
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
const click = async (label: string) => act(async () => button(label).click());
 async function fill(id: string | HTMLInputElement, value: string) {
   const input = typeof id === "string" ? field(id) : id;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
 async function open(program = initial, role = "owner", requests: string[] = []) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), { matches: false, media }));
  const writes: object[] = [];
  const path = "/apps/v1/workspaces/ws/projects/store/partner/programs/tea";
   vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
     requests.push(`${init.method} ${url.pathname}`);
     if (url.pathname === path && init.method === "GET") return Response.json(program);
     if (![path, `${path}/configure`, `${path}/approve`, `${path}/archive`].includes(url.pathname)) throw new Error("Unexpected request");
    writes.push(JSON.parse(String(init.body)));
    return Response.json({ error: { code: "CONFLICT", message: "Reload this program" } }, { status: 409 });
  });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  cache.setQueryData(["workspace-role", "ws"], { role });
  const base = createRootRouteWithContext<{ workspaceId: string }>()();
  const child = createRoute({ getParentRoute: () => base, path: "/$workspaceId", component: () => <PartnerEditor {...scope} /> });
  const router = createRouter({ routeTree: base.addChildren([child]), context: { workspaceId: "ws" },
    history: createMemoryHistory({ initialEntries: ["/ws"] }) });
  root = createRoot(document.body.appendChild(host));
  await act(async () => root.render(<QueryClientProvider client={cache}><ConsoleAuthClientProvider value={authClient}>
    <ConsoleWorkspaceProvider value="ws"><RouterProvider router={router} /></ConsoleWorkspaceProvider>
  </ConsoleAuthClientProvider></QueryClientProvider>));
  await vi.waitFor(() => expect(button("Design")).toBeTruthy());
  return writes;
}

it("designRoundTrip: Верхний левый — discard restores the saved launcher and a refused edit keeps only its changed fields", async () => {
  const writes = await open();
  await click("Design");
  const trigger = host.querySelector<HTMLElement>('[data-testid="refref-widget-trigger"]')!;
  expect([trigger.style.top, trigger.style.left, trigger.textContent]).toEqual(["24px", "24px", "Пригласить"]);
  await fill("classic-triggerText", "x".repeat(41));
  expect(trigger.textContent).toBe("x".repeat(41));
  await click("Discard design");
  expect(trigger.textContent).toBe("Пригласить");
  await fill("classic-title", "Приглашение");
  await click("Installation"); await click("Design"); await click("Save design");
  expect(writes).toEqual([{ revision: 3, widgetConfig: { title: "Приглашение" } }]);
  expect(field("classic-title").value).toBe("Приглашение");
});

it("Не потерять купон: changing cash alone omits the independently confirmed signup discount", async () => {
  const writes = await open({ ...initial, rules: [...initial.rules, { id: "coupon", origin: "template", name: "Coupon", description: null,
    priority: 90, type: "referee_signup_discount", isActive: true, config: { participantType: "referee", trigger: { event: "signup" },
      reward: { type: "discount", currency: "EUR", unit: "percent", amount: 10 } } }] });
  await click("Rewards");
  await fill("cash-value", "6.50"); await click("Save rewards");
  expect(writes[0]).toMatchObject({ cash: { valueType: "fixed", value: 6.5, currency: "EUR" } });
  expect(writes[0]).not.toHaveProperty("signupDiscount");
  await act(async () => field("coupon-enabled").click()); await click("Save rewards");
  expect(writes[1]).toMatchObject({ signupDiscount: null });
});

it("Шесть знаков: discount-only Double does not silently round a seventh digit or add commission", async () => {
  const writes = await open({ ...initial, templateId: "double-sided", rules: [], rewardConfig: {
    referee: { type: "discount", currency: "RUB", valueType: "percentage", value: 5, minPurchaseAmount: 50, validityDays: 30 },
  }, currency: "RUB", period: { startDate: "2026-01-01T00:00:00.000Z", endDate: null } });
  await click("Rewards");
  await fill("discount-value", "0.0000001"); await click("Save rewards");
  expect(writes).toEqual([]);
  await fill("discount-value", "0.000001"); await click("Save rewards");
  expect(writes[0]).toMatchObject({ serverTracking: true, basis: null,
    discount: { valueType: "percentage", value: 0.000001, minPurchaseAmount: 50, validityDays: 30, currency: "RUB" } });
  expect(writes[0]).not.toHaveProperty("cash");
});

it("Шесть знаков: a timed checkout discount needs a UTC start before it can enter review", async () => {
  const writes = await open({ ...initial, templateId: "double-sided", rules: [], rewardConfig: {
    referee: { type: "discount", currency: "EUR", valueType: "fixed", value: 5, validityDays: 30 },
  } });
  await click("Rewards");
  await fill("discount-value", "6.25");
  await click("Save rewards");
  expect(host.textContent).toContain("Set a UTC start date");
  expect(writes).toEqual([]);
  await fill("program-start", "2026-03-01T10:00");
  await click("Save rewards");
  expect(writes).toEqual([expect.objectContaining({ startDate: "2026-03-01T10:00:00.000Z",
    discount: { valueType: "fixed", value: 6.25, currency: "EUR", validityDays: 30 } })]);
});

it("approval sends the saved period and fingerprints, then clears both confirmations after a conflict", async () => {
  const period = { startDate: "2026-01-03T07:00:00.123Z", endDate: null };
  const writes = await open({ ...initial, status: "pending_approval", period, basis: "base_amount" });
  await click("Rewards");
  const approve = button("Approve saved terms");
  const checks = [...approve.form!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  await act(async () => { for (const input of checks) input.click(); });
  await click("Approve saved terms");
  expect(writes).toEqual([{ revision: 3, version: 2, reviewedPeriod: period, currency: "EUR", basis: "base_amount",
    termsFingerprint: "a".repeat(64), reviewFingerprint: "b".repeat(64), calculationVersion: 1,
    ownershipPolicyVerified: true, edgeExamplesApproved: true }]);
  expect(checks.map(input => input.checked)).toEqual([false, false]);
  await click("Approve saved terms");
  expect(writes).toHaveLength(1);
});

it("an imported nonstandard coupon unit requires reconciliation rather than an implicit fixed discount", async () => {
  await open({ ...initial, rules: [{ id: "coupon", origin: "template", name: "Imported", description: null, priority: 90,
    type: "referee_signup_discount", isActive: true, config: { reward: { type: "discount", amount: 10, currency: "USD", unit: "percentage" } } }] });
  await click("Rewards");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Reconcile");
  expect(button("Save rewards")).toBeUndefined();
});

it("Установка: members get the absolute partner snippet without a signing secret or a browser program selector", async () => {
   const requests: string[] = [];
   const writes = await open(initial, "member", requests);
  await click("Installation");
  const code = [...host.querySelectorAll("pre")].find(node => node.textContent.includes("window.RefRef.init"))!.textContent;
  expect(code).toContain(`${config.partnerOrigin}/assets/widget.v1.js`);
  expect(code).toContain(`${config.partnerOrigin}/tracking`);
  expect(code).not.toMatch(/programId|secret|apiKey|referralLink/i);
   expect(host.querySelector('a[href$="/settings/secrets"]')).toBeNull();
   const copied: string[] = [];
   vi.stubGlobal("navigator", { language: navigator.language, clipboard: { writeText: async (value: string) => { copied.push(value); } } });
   await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Copy the classic tracking"]')!.click());
   expect(copied[0]).toContain('const productId = "store";');
   expect(copied[0]).toContain('const programId = "tea";');
   expect(copied[0]).toContain(`${config.partnerOrigin}/tracking`);
   expect(requests).toEqual(["GET /apps/v1/workspaces/ws/projects/store/partner/programs/tea"]);
   expect(writes).toEqual([]);
 });

it("archives only after confirmation and sends the selected program's current revision", async () => {
  const requests: string[] = [];
  const writes = await open(initial, "owner", requests);
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal("confirm", confirm);
  await click("Archive partner program");
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Existing history is retained"));
  expect(writes).toEqual([]);
  await click("Archive partner program");
  expect(requests.filter(path => path.startsWith("POST"))).toEqual([
    "POST /apps/v1/workspaces/ws/projects/store/partner/programs/tea/archive",
  ]);
  expect(writes).toEqual([{ revision: 3 }]);
});

function labelled(name: string) {
  return [...host.querySelectorAll("label")].find(label => label.firstChild?.textContent?.trim() === name)!.querySelector("input")!;
}

it("keeps landing, name, title and color through Back and a refused rename, and discards each saved section", async () => {
  const writes = await open();
  const url = host.querySelector<HTMLInputElement>('input[type="url"]')!;
  const name = host.querySelector<HTMLInputElement>('input[name="name"]')!;
  await fill(url, "https://shop.test/landing");
  await fill(name, "Renamed");
  await click("Design");
  await fill("classic-title", "Unpublished");
  await fill(labelled("--primary"), "#abcdef");
  await click("Brand");
  await click("Save brand");
  expect(writes).toEqual([{ revision: 3, name: "Renamed", brandConfig: { primaryColor: "#112233", landingPageUrl: "https://shop.test/landing" } }]);
  expect([name.value, url.value, field("classic-title").value, labelled("--primary").value])
    .toEqual(["Renamed", "https://shop.test/landing", "Unpublished", "#abcdef"]);
  await act(async () => name.form!.querySelector<HTMLButtonElement>('button[type="button"]')!.click());
  await click("Design");
  await click("Discard design");
  expect([name.value, url.value, field("classic-title").value, labelled("--primary").value])
    .toEqual(["Tea", "https://shop.test/", "Чай", "#112233"]);
});

it("hydrates partial and default palettes without reusing the previous landing or colors", async () => {
  const program = { ...initial };
  await open(program);
  await click("Design");
  const colors = () => [labelled("--primary").value, labelled("--secondary").value];
  const secondary = colors()[1];
  expect(secondary).toBeTruthy();
  const refresh = async (cssVariables: Record<string, string>) => {
    program.widgetConfig = { ...legacyWidgetDefaults, cssVariables };
    program.brandConfig = null;
    program.revision++;
    await act(async () => cache.invalidateQueries({ queryKey: ["console", "ws", "partner.get"] }));
    await vi.waitFor(() => expect(labelled("--primary").value).toBe(cssVariables["--primary"]));
  };
  await refresh({ "--primary": "#456789", "--secondary": "#654321" });
  expect(colors()).toEqual(["#456789", "#654321"]);
  await refresh({ "--primary": "#fedcba" });
  expect(colors()).toEqual(["#fedcba", secondary]);
  expect(host.querySelector<HTMLInputElement>('input[type="url"]')!.value).toBe("");
  program.widgetConfig = legacyWidgetDefaults;
  program.revision++;
  await act(async () => cache.invalidateQueries({ queryKey: ["console", "ws", "partner.get"] }));
  await vi.waitFor(() => expect(colors()[0]).not.toBe("#fedcba"));
  expect(colors()[0]).toBeTruthy();
  expect(colors()[1]).toBe(secondary);
});

it.each(["saved terms", "edited start", "edited end", "saved start", "saved end"])(
  "requires fresh acknowledgement after a change to %s", async change => {
    const program = { ...initial, status: "pending_approval" };
    const writes = await open(program);
    await click("Rewards");
    const approve = () => button("Approve saved terms");
    const checks = () => [...approve().form!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    const acknowledge = async () => act(async () => { for (const input of checks()) input.click(); });
    expect(approve().disabled).toBe(true);
    await acknowledge();
    expect(approve().disabled).toBe(false);
    if (change.startsWith("edited")) {
      const dates = host.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]');
      await fill(dates.item(change.endsWith("start") ? 0 : 1), "2099-01-01T12:00");
      expect(checks().every(input => !input.checked)).toBe(true);
      expect(approve().disabled).toBe(true);
      await act(async () => field("program-start").form!.querySelector<HTMLButtonElement>('button[type="button"]')!.click());
    } else {
      if (change === "saved terms") program.termsFingerprint = "d".repeat(64);
      else program.period = { ...program.period, [change.endsWith("start") ? "startDate" : "endDate"]: "2099-01-01T12:00:00.000Z" };
      await act(async () => cache.invalidateQueries({ queryKey: ["console", "ws", "partner.get"] }));
    }
    await vi.waitFor(() => expect(approve().disabled).toBe(true));
    expect(checks().map(input => input.checked)).toEqual([false, false]);
    await click("Approve saved terms");
    expect(writes).toEqual([]);
    await acknowledge();
    expect(approve().disabled).toBe(false);
  },
);

it("ignores disabled Double remnants, never enabled negative amounts, zero limits or invalid precision", async () => {
  const writes = await open({ ...initial, templateId: "double-sided", rewardConfig: { firstPaidOnly: true }, rules: [] });
  await click("Rewards");
  const toggle = async (id: string) => act(async () => field(`${id}-enabled`).click());
  const reject = async () => {
    await click("Save rewards");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Use positive amounts");
    expect(writes).toEqual([]);
  };
  await toggle("cash");
  for (const amount of ["0", "0.001", "-1"]) {
    await fill("cash-value", amount);
    await reject();
  }
  await toggle("cash");
  await toggle("discount");
  await fill("discount-value", "100.000001");
  await reject();
  await fill("discount-value", "10");
  for (const amount of ["1.001", "100000000", "0"]) {
    await fill(labelled("Minimum purchase"), amount);
    await reject();
  }
  await fill(labelled("Minimum purchase"), "50");
  await fill(labelled("Days from program start"), "0");
  await reject();
  await fill("discount-value", "-1");
  await reject();
  await toggle("discount");
  await click("Save rewards");
  expect(writes).toEqual([{ revision: 3, serverTracking: true, firstPaidOnly: true, basis: null, currency: "EUR" }]);
});

it("requires explicit retirement of a retained F signup cash rule before editing checkout", async () => {
  const writes = await open({ ...initial, mode: "frozen", serverTracking: true, basis: "payable_amount",
    rules: [...initial.rules, { ...initial.rules[0]!, id: "welcome", type: "welcome_bonus", name: "Signup", origin: "custom",
      config: { ...initial.rules[0]!.config, trigger: { event: "signup" }, participantType: "referee" } }] });
  await click("Rewards");
  await fill("cash-value", "6");
  const check = host.querySelector<HTMLInputElement>('input[type="checkbox"][required]')!;
  expect(check.closest("label")?.textContent).toContain("Retire incompatible rule Signup (welcome)");
  await click("Save rewards");
  expect(writes).toEqual([]);
  await act(async () => check.click());
  await click("Save rewards");
  expect(writes).toMatchObject([{ excludedIds: ["welcome"], cash: { value: 6 }, basis: "payable_amount" }]);
});

it("shows historical installation and referral value without replacing the saved cash rule", async () => {
  const writes = await open({ ...initial, history: { installationComplete: true,
    referralReward: { amount: -15, currency: "USD" } } });
  const history = host.querySelector("header details")!;
  expect(history.textContent).toContain("Installation was marked complete.");
  expect(history.textContent).toContain("Historical referral reward: -15 USD");
  expect(history.textContent).toContain("does not confirm delivery");
  await click("Rewards");
  expect(Number(field("cash-value").value)).toBe(5);
  expect(writes).toEqual([]);
});

it("reports a revision conflict immediately but blocks resubmission until refresh finishes", async () => {
  const writes = await open();
  const original = fetch;
  const refresh = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", (url: URL, init: RequestInit) =>
    init.method === "GET" ? refresh.promise : original(url, init));
  await click("Design");
  await fill("classic-title", "Tea time");
  await click("Save design");
  try {
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Reload this program");
    expect(button("Save design").matches(":disabled")).toBe(true);
    await click("Save design");
    expect(writes).toHaveLength(1);
  } finally {
    await act(async () => refresh.resolve(Response.json(initial)));
  }
});

it("finishes an unmounted write without spinning timers or invalidating another user's data", async () => {
  await open();
  const reply = Promise.withResolvers<Response>();
  const save = vi.fn(() => reply.promise);
  vi.stubGlobal("fetch", save);
  await click("Design");
  await fill("classic-title", "Tea time");
  await click("Save design");
  expect(save).toHaveBeenCalledOnce();
  const key = (expectedUserId: string) => ["console", "ws", "partner.catalog", { projectId: scope.projectId, expectedUserId }];
  cache.setQueryData(key(scope.userId), [initial]);
  cache.setQueryData(key("another"), [initial]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], loopLimit: 50 });
  try {
    await act(async () => root.render(null));
    await act(async () => { await vi.runAllTimersAsync(); });
    await act(async () => reply.resolve(Response.json({ programId: "tea", status: "active", revision: 4, version: 2 })));
    expect(cache.getQueryState(key(scope.userId))?.isInvalidated).toBe(true);
    expect(cache.getQueryState(key("another"))?.isInvalidated).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
