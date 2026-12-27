// @vitest-environment jsdom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryHistory } from "@tanstack/react-router";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { App, createAppRouter } from "./router";
import { queryClient } from "./lib/query-client";
import { authEntry, invitationURL } from "./lib/partner-entry";
import { config } from "./lib/config";
import { formatPartnerAmount } from "./lib/partner-language";

const session = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const create = (id: string) => ({ data: { session: { id: `session-${id}` }, user: { id, emailVerified: true } }, isPending: false, error: null });
  let value = create("alice");
  return {
    current: () => value,
    change(id: string) { value = create(id); listeners.forEach(fn => fn()); },
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    list: vi.fn(),
  };
});
vi.mock("./lib/auth-client", () => ({ authClient: {
  useSession: () => useSyncExternalStore(session.subscribe, session.current),
  organization: { list: session.list },
} }));

let root: Root, container: HTMLElement;
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const forbidden = () => response({ error: { code: "FORBIDDEN", message: "Access changed" } }, 403);
const refused = () => response({ error: { code: "CONFLICT", message: "Review changed" } }, 409);
const projectId = "shop-a", programId = "cash-a";
const date = "2026-01-03T11:00:00.000Z";
const publication = (termsId: string) => ({
  termsId, programId, projectId, programName: "Merchant A", body: `Terms ${termsId} <strong>text</strong>`,
  publishedAt: date, version: 1, startDate: null, endDate: null,
  economics: { currency: "RUB", calculationVersion: 1, basis: "payable_amount" }, effectiveRules: [],
});
const code = { codeId: "code1", programId, code: "anna10", isActive: true };
const network = vi.fn<typeof fetch>();
const path = (input: Parameters<typeof fetch>[0]) => new URL(input instanceof Request ? input.url : input).pathname;
const header = (init?: RequestInit) => new Headers(init?.headers).get("x-refref-user");

beforeAll(() => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  Reflect.set(Element.prototype, "getAnimations", () => []);
  window.matchMedia = media => Object.assign(new EventTarget(), {
    matches: false, media, onchange: null, addListener() {}, removeListener() {},
  });
  window.scrollTo = () => {};
});
beforeEach(() => {
  session.change("alice");
  vi.clearAllMocks();
  vi.stubGlobal("fetch", network);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});
async function open(href: string) {
  const router = createAppRouter(createMemoryHistory({ initialEntries: [href] }));
  await act(async () => root.render(<App router={router} />));
  return router;
}
async function until(check: () => void) {
  const deadline = Date.now() + 3000;
  for (;;) {
    try { check(); return; } catch (error) { if (Date.now() > deadline) throw error; }
    await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  }
}
const text = () => container.textContent;
const userA = () => response([{ projectId, projectName: "Shop A", environment: "live", verifiedAt: date }]);
const summary = () => response({ projectId, programs: [
  { programId, programName: "Merchant A", status: "active", canActivateCodes: false, codes: [code], acceptances: [] },
] });

it("partner-only URLs never bootstrap a workspace or carry a stale report into a second account", async () => {
  let release!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { release = resolve; });
  let pending: AbortSignal | undefined;
  network.mockImplementation(async (input, init) => {
    if (header(init) === "bob") return path(input).endsWith("/memberships") ? response([]) : forbidden();
    if (path(input).endsWith("/memberships")) return userA();
    if (path(input).endsWith("/summary")) return summary();
    if (path(input).endsWith("/code-stats")) { pending = init?.signal ?? undefined; return delayed; }
    return forbidden();
  });
  await open(`/participant-portal?productId=${projectId}`);
  await until(() => expect(pending?.aborted).toBe(false));
  await act(async () => session.change("bob"));
  expect(pending?.aborted).toBe(true);
  expect(text()).not.toContain("anna10");
  await act(async () => release(response([{ ...code, programName: "Merchant A", metrics: [
    { mode: "frozen", currency: "RUB", paidPurchases: 1, paidAmountMinor: "123456", approvedMinor: "0", pendingMinor: "0",
      adjustedPaidMinor: "0", netPaidMinor: "123456", adjustedMinor: "0", netMinor: "0",
      rejectedMinor: "0", disbursedMinor: "0" },
  ] }])));
  expect(text()).not.toContain("Merchant A");
  expect(text()).not.toContain(formatPartnerAmount(123456n, "RUB"));
  expect(session.list).not.toHaveBeenCalled();
});

it("a refusal on the selected period removes both the previous report and controls", async () => {
  let denied = false;
  network.mockImplementation(async input => {
    if (path(input).endsWith("/memberships")) return userA();
    if (path(input).endsWith("/summary")) return summary();
    if (path(input).endsWith("/code-stats")) return denied ? forbidden() : response([{ ...code,
      programName: "Merchant A", metrics: [{ mode: "offer", currency: "RUB", paidPurchases: 1,
        adjustedPaidMinor: "-1", netPaidMinor: "9007199254740992", adjustedMinor: "0", netMinor: "0",
        paidAmountMinor: "9007199254740993", approvedMinor: "0", pendingMinor: "0", rejectedMinor: "0", disbursedMinor: "0" }] }]);
    return forbidden();
  });
  await open(`/participant-portal?productId=${projectId}`);
  await until(() => expect(text()).toContain("anna10"));
  const period = container.querySelector<HTMLSelectElement>("#partner-period")!;
  denied = true;
  await act(async () => {
    period.value = period.value === "90" ? "365" : "90";
    period.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await until(() => expect(container.querySelector("[role=alert]")).not.toBeNull());
  expect(container.querySelector("#partner-period")).toBeNull();
  expect(text()).not.toContain("anna10");
});

it("only current acceptance unlocks creation and activation, but an older edition still allows deactivation", async () => {
  let canActivateCodes = false;
  const disabled = { ...code, codeId: "code2", code: "anna20", isActive: false };
  network.mockImplementation(async input => {
    if (path(input).endsWith("/memberships")) return userA();
    if (path(input).endsWith("/summary")) return response({ projectId, programs: [{
      programId, programName: "Merchant A", status: "active", canActivateCodes, codes: [code, disabled],
      acceptances: [{ termsId: "old", version: 1, acceptedAt: date, publishedAt: date }],
    }] });
    if (path(input).endsWith("/code-stats")) return response([]);
    return forbidden();
  });
  const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent.startsWith(label))!;
  await open(`/participant-portal?productId=${projectId}`);
  await until(() => expect(button("Activate code").disabled).toBe(true));
  expect(button("Disable code").disabled).toBe(false);
  expect(container.querySelector('input[name="code"]')).toBeNull();
  expect(container.querySelector('a[href$="/rules/old"]')).not.toBeNull();
  canActivateCodes = true;
  await act(async () => button("Refresh results").click());
  await until(() => expect(button("Activate code").disabled).toBe(false));
  expect(container.querySelector('input[name="code"]')).not.toBeNull();
});

it("an already enrolled partner checking for updated terms receives an answer without another join", async () => {
  network.mockImplementation(async input => path(input).endsWith("/participation")
    ? response({ projectId, programId, programName: "Merchant A", state: "joined", codes: [code] })
    : forbidden());
  await open(`/participant-portal/join/${programId}`);
  await until(() => expect(text()).toContain("No new rules to accept"));
  expect(container.querySelector("form")).toBeNull();
  expect(container.querySelector(`a[href*="productId=${projectId}"]`)).not.toBeNull();
  expect(network.mock.calls.every(([, options]) => options?.method === "GET")).toBe(true);
});

it("a changed edition requires a second explicit consent and retries keep the original code", async () => {
  let edition = "old", attempts = 0;
  network.mockImplementation(async (input, init) => {
    if (path(input).endsWith("/participation")) return response({ projectId, programId, programName: "Merchant A",
      state: "join", rules: publication(edition), codes: [], suggestedCode: "anna10" });
    if (path(input).endsWith("/code-availability")) return response({ code: "anna10", available: true });
    if (path(input).endsWith("/join")) {
      attempts++;
      expect(header(init)).toBe("alice");
      expect(JSON.parse(String(init?.body))).toEqual({ code: "anna10", termsId: edition, acceptRules: true });
      if (edition === "old") { edition = "new"; return refused(); }
      return response(code);
    }
    if (path(input).endsWith("/memberships")) return userA();
    if (path(input).endsWith("/summary")) return summary();
    if (path(input).endsWith("/code-stats")) return response([{ ...code, programName: "Merchant A", metrics: [] }]);
    return forbidden();
  });
  const router = await open(`/participant-portal/join/${programId}`);
  const accept = () => container.querySelector<HTMLInputElement>("#accept-programme-rules")!;
  const button = () => container.querySelector<HTMLButtonElement>("button[type=submit]")!;
  for (const id of ["old", "new"]) {
    await until(() => expect(text()).toContain(`Terms ${id} <strong>text</strong>`));
    expect(accept().checked).toBe(false);
    expect(button().disabled).toBe(true);
    await act(async () => accept().click());
    await until(() => expect(button().disabled).toBe(false));
    await act(async () => button().click());
  }
  await until(() => expect(router.state.location.pathname).toMatch(/^\/participant-portal\/?$/));
  expect(router.state.location.search).toMatchObject({ productId: projectId });
  expect(attempts).toBe(2);
  await until(() => expect(text()).toContain("anna10"));
  expect(session.list).not.toHaveBeenCalled();
});

it("rechecks an archived publication after an account switch, keeping merchant markup inert", async () => {
  network.mockImplementation(async (input, init) => path(input).endsWith("/rules/reviewed") && header(init) === "alice"
    ? response(publication("reviewed")) : forbidden());
  await open("/participant-portal/rules/reviewed");
  await until(() => expect(text()).toContain("Terms reviewed <strong>text</strong>"));
  expect(container.querySelector("strong")?.textContent).not.toBe("text");
  await act(async () => session.change("bob"));
  expect(text()).not.toContain("Terms reviewed");
  await until(() => expect(container.querySelector("[role=alert]")).not.toBeNull());
  expect(session.list).not.toHaveBeenCalled();
});

it("old auth links return only to checked local pages and never accept invitations on GET", () => {
  const app = "https://console.example.test";
  const auth = config.authAppURL;
  const check = (view: string, search = "") => authEntry(view, search, app);
  for (const [view, target] of Object.entries({ "sign-in": "sign-in", "sign-up": "sign-up", "reset-password": "reset-password",
    "email-verification": "check-email", "magic-link": "sign-in", "forgot-password": "forgot-password" }))
    expect(check(view)).toBe(`${auth}/${target}`);
  expect(check("sign-out")).toBeUndefined();
  expect(invitationURL("a_b-c")).toBe(`${auth}/accept-invitation/a_b-c`);
  expect(invitationURL("../api")).toBeUndefined();
  expect(check("sign-in", "callbackUrl=/accept-invitation/invite1&token=old")).toBe(`${auth}/sign-in?redirectTo=%2Faccept-invitation%2Finvite1`);
  expect(check("reset-password", "token=tok_1")).toBe(`${auth}/reset-password?token=tok_1`);
  for (const search of ["callbackUrl=/other", "callbackUrl=//evil.test", "redirectTo=/auth/sign-out", "redirectTo=/x&redirectTo=/y",
    "redirectTo=/x&callbackUrl=/accept-invitation/a", "redirectTo=https://foreign.test/", "redirectTo=/participant-portal/join/a%3Ftoken%3Ddemo"])
    expect(check("sign-in", search)).toBe(`${auth}/sign-in`);
  expect(network).not.toHaveBeenCalled();
});
