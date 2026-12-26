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
  currency: "EUR", basis: null, serverTracking: false, period: { startDate: null, endDate: null },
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
async function fill(id: string, value: string) {
  const input = field(id);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function open(program = initial, role = "owner") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), { matches: false, media }));
  const writes: object[] = [];
  const path = "/apps/v1/workspaces/ws/projects/store/partner/programs/tea";
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === path && init.method === "GET") return Response.json(program);
    if (![path, `${path}/configure`, `${path}/approve`].includes(url.pathname)) throw new Error("Unexpected request");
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
  const writes = await open(initial, "member");
  await click("Installation");
  const code = [...host.querySelectorAll("pre")].find(node => node.textContent.includes("window.RefRef.init"))!.textContent;
  expect(code).toContain(`${config.partnerOrigin}/assets/widget.v1.js`);
  expect(code).toContain(`${config.partnerOrigin}/tracking`);
  expect(code).not.toMatch(/programId|secret|apiKey|referralLink/i);
  expect(host.querySelector('a[href$="/settings/secrets"]')).toBeNull();
  expect(writes).toEqual([]);
});
