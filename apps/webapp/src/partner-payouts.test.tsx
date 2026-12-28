// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryHistory } from "@tanstack/react-router";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { PayoutRequests } from "./components/partner/payout-requests";
import { App, createAppRouter } from "./router";
import { authClient } from "./lib/auth-client";
import { formatPartnerAmount } from "./lib/partner-language";
import { queryClient } from "./lib/query-client";

const session = (id = "original", userId = "owner", name = "Owner") =>
  Response.json({ session: { id, userId }, user: { id: userId, name, emailVerified: true } });
let readSession: () => Response | Promise<Response>;
const network = vi.fn<typeof fetch>();
const idempotencyKey: unknown = expect.stringMatching(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
function postedBody(init?: RequestInit): unknown {
  if (typeof init?.body !== "string") throw new Error("Expected a JSON request");
  return JSON.parse(init.body);
}
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const path = (input: Parameters<typeof fetch>[0]) => new URL(input instanceof Request ? input.url : input);
const projectId = "shop", workspaceId = "merchant", userId = "operator";
const date = "2026-01-03T11:00:00.000Z";
const recipient = { name: "Private payee", details: "Synthetic details" };
const payout = { projectId, participantId: "owner-party", id: "withdrawal", status: "requested", currency: "RUB",
  createdAt: date, completedAt: null, assignedTo: null, amountMinor: "9007199254740993" };
const balance = { currency: "RUB", availableMinor: payout.amountMinor, eligibleMinor: payout.amountMinor, reservedMinor: "0",
  completedMinor: "0", reviewHold: false, setoffHold: false, programs: [] };
let root: Root, container: HTMLElement;
beforeAll(() => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  Reflect.set(Element.prototype, "getAnimations", () => []);
  window.matchMedia = media => Object.assign(new EventTarget(), {
    matches: false, media, onchange: null, addListener() {}, removeListener() {},
  });
  window.scrollTo = () => {};
});
beforeEach(() => {
  readSession = session;
  vi.stubGlobal("fetch", network);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  network.mockReset();
});
async function until(check: () => void) {
  const deadline = Date.now() + 3000;
  for (;;) {
    try { check(); return; } catch (error) { if (Date.now() > deadline) throw error; }
    await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  }
}
const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[name="${name}"]`);
async function openWallet(fetchWallet: (url: URL, init?: RequestInit) => Promise<Response>) {
  network.mockImplementation(async (input, init) => {
    const url = path(input);
    if (url.pathname === "/api/auth/get-session") return readSession();
    if (url.pathname.endsWith("/memberships")) return response([{ projectId, projectName: "Shop", environment: "live", verifiedAt: date }]);
    if (url.pathname.endsWith("/summary")) return response({ projectId, programs: [] });
    if (url.pathname.endsWith("/commissions") || (url.pathname.endsWith("/payouts") && init?.method === "GET"))
      return response({ items: [], nextCursor: null });
    return fetchWallet(url, init);
  });
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/participant-portal"] }));
  await act(async () => {
    authClient.$store.notify("$sessionSignal");
    root.render(<App router={router} />);
  });
  await until(() => expect(button("wallet")).not.toBeNull());
  await act(async () => button("wallet")!.click());
}

it("payoutVisibility: signed debt and review or setoff holds never offer a withdrawal", async () => {
  await openWallet(async () => response({ balances: [
    { ...balance, availableMinor: "-81", eligibleMinor: "-81" },
    { ...balance, currency: "USD", reviewHold: true },
    { ...balance, currency: "GBP", setoffHold: true, programs: [
      { programId: "first", adjustedMinor: "-100", eligibleMinor: "-100" },
      { programId: "second", adjustedMinor: "0", eligibleMinor: "100" },
    ] },
  ], categories: [] }));
  await until(() => expect(container.textContent).toContain(formatPartnerAmount(-81n, "RUB")));
  expect(container.textContent).toContain(formatPartnerAmount(-100n, "GBP"));
  expect(container.textContent).toContain(formatPartnerAmount(100n, "GBP"));
  expect(container.querySelector("button[name=withdraw]:enabled")).toBeNull();
});

it("payoutVisibility: opening the editor is explicit and logout discards a late recipient", async () => {
  let resolve!: (response: Response) => void, signal: AbortSignal | undefined;
  await openWallet(async (url, init) => {
    if (!url.searchParams.has("editRecipient")) return response({ balances: [balance], categories: [] });
    signal = init?.signal ?? undefined;
    return new Promise<Response>(done => { resolve = done; });
  });
  await until(() => expect(button("withdraw")).not.toBeNull());
  expect(signal).toBeUndefined();
  await act(async () => button("withdraw")!.click());
  await until(() => expect(signal?.aborted).toBe(false));
  readSession = () => Response.json({ message: "Signed out" }, { status: 401 });
  await act(async () => authClient.$store.notify("$sessionSignal"));
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve(response({ balances: [balance], categories: [], recipient })));
  expect(container.innerHTML).not.toContain(recipient.details);
  expect(container.querySelector("textarea")).toBeNull();
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
});

async function loseWithdrawalResponse(retry: () => Response = () => response(payout)) {
  const attempts: unknown[] = [];
  await openWallet(async (url, init) => {
    if (url.pathname.endsWith("/wallet")) return response({ balances: [balance], categories: [],
      ...(url.searchParams.has("editRecipient") && { recipient }) });
    attempts.push(postedBody(init));
    if (attempts.length === 1) throw new TypeError("connection lost");
    return retry();
  });
  await until(() => expect(button("withdraw")).not.toBeNull());
  await act(async () => button("withdraw")!.click());
  await until(() => expect(container.querySelector("textarea")?.value).toBe(recipient.details));
  const amount = container.querySelector<HTMLInputElement>("input[name=amount]")!;
  amount.value = "90071992547409,93";
  await act(async () => container.querySelector<HTMLInputElement>("input[name=confirmed]")!.click());
  const submit = () => amount.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await act(async () => { submit(); submit(); });
  await until(() => expect(container.querySelector("[role=alert]")).not.toBeNull());
  expect(attempts).toEqual([{ amountMinor: payout.amountMinor, currency: "RUB", recipient, idempotencyKey }]);
  return attempts;
}

const retryButton = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Retry request");

it("payoutVisibility: double submit and a real focus refresh preserve the exact amount, recipient and key", async () => {
  const attempts = await loseWithdrawalResponse();
  const refresh = Promise.withResolvers<Response>();
  readSession = () => refresh.promise;
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(container.textContent).toContain("Checking access");
  expect(container.querySelector("textarea")).toBeNull();
  expect(retryButton()).toBeUndefined();
  await act(async () => refresh.resolve(session("original", "owner", "Updated profile")));
  await until(() => expect(retryButton()?.disabled).toBe(false));
  expect(button("withdraw")).toBeNull();
  expect(container.textContent).toContain(recipient.details);
  expect(attempts).toHaveLength(1);
  await act(async () => retryButton()!.click());
  await until(() => expect(container.textContent).toContain("Request recorded"));
  expect(attempts).toEqual([attempts[0], attempts[0]]);
});

it.each([
  ["a new session for the same owner", () => session("next")],
  ["a different owner", () => session("next", "other")],
  ["a failed session check", () => Response.json({ message: "Unavailable" }, { status: 503 })],
] as const)("payoutVisibility: %s discards the uncertain withdrawal", async (_, next) => {
  const attempts = await loseWithdrawalResponse();
  readSession = next;
  await act(async () => authClient.$store.notify("$sessionSignal"));
  await until(() => expect(container.textContent).not.toContain("Checking access"));
  expect(container.innerHTML).not.toContain(recipient.details);
  expect(retryButton()).toBeUndefined();
  readSession = session;
  await act(async () => authClient.$store.notify("$sessionSignal"));
  await until(() => expect(button("wallet")?.getAttribute("aria-expanded")).toBe("false"));
  expect(retryButton()).toBeUndefined();
  expect(attempts).toHaveLength(1);
});

it("payoutVisibility: an access refusal clears a pending retry even if the session still verifies", async () => {
  const attempts = await loseWithdrawalResponse(() => response({ error: { code: "FORBIDDEN", message: "Access changed" } }, 403));
  await act(async () => retryButton()!.click());
  await until(() => expect(container.textContent).toContain("Access changed"));
  expect(container.innerHTML).not.toContain(recipient.details);
  await act(async () => container.querySelector<HTMLButtonElement>("[role=alert] button")!.click());
  await until(() => expect(button("wallet")?.getAttribute("aria-expanded")).toBe("false"));
  expect(retryButton()).toBeUndefined();
  expect(attempts).toEqual([attempts[0], attempts[0]]);
});

it("payoutVisibility: a claimed request needs the assignee's non-execution evidence before release", async () => {
  const posted: unknown[] = [];
  const processing = { ...payout, status: "processing", assignedTo: userId };
  const rejected = { ...payout, status: "rejected" };
  network.mockImplementation(async (input, init) => {
    const { pathname } = path(input);
    if (pathname.endsWith("/payouts")) return response({ items: posted.length ? [rejected] : [processing], nextCursor: null });
    if (pathname.endsWith("/claim")) throw new Error("Account rotated; no second claim allowed");
    posted.push(postedBody(init));
    return response(rejected);
  });
  await act(async () => root.render(<PayoutRequests {...{ workspaceId, projectId, userId }} />));
  await until(() => expect(button("claim")).not.toBeNull());
  expect(container.textContent).not.toContain(recipient.details);
  await until(() => expect(button("reject")?.disabled).toBe(true));
  container.querySelector<HTMLInputElement>("input[name=reason]")!.value = "No transfer";
  await act(async () => container.querySelector<HTMLInputElement>("input[name=transferNotExecutedVerified]")!.click());
  await act(async () => button("reject")!.click());
  await until(() => expect(container.textContent).not.toContain(recipient.details));
  expect(posted).toEqual([{ reason: "No transfer", transferNotExecutedVerified: true }]);
});

it("payoutVisibility: rotation does not require a second claim to record a completed transfer", async () => {
  const operations: string[] = [];
  const processing = { ...payout, status: "processing", assignedTo: userId };
  const completed = { ...processing, status: "completed", completedAt: "2026-01-03T12:00:00.000Z" };
  network.mockImplementation(async (input, init) => {
    const { pathname } = path(input);
    if (pathname.endsWith("/payouts")) return response({ items: operations.length ? [{
      ...completed, executionMethod: "manual", provider: "manual", externalReference: "original-bank",
      audit: [{ status: "completed", actorId: "confirming-operator", at: completed.completedAt }],
    }] : [
      { ...processing, id: "someone-elses", assignedTo: "other" }, processing,
    ], nextCursor: null });
    operations.push(pathname);
    expect(postedBody(init)).toMatchObject({ externalReference: "original-bank", paymentAndNoRefundVerified: true });
    return response(completed);
  });
  await act(async () => root.render(<PayoutRequests {...{ workspaceId, projectId, userId }} />));
  await until(() => expect(button("complete")?.disabled).toBe(true));
  expect(container.querySelector("li")!.querySelector("button")).toBeNull();
  const input = (name: string) => container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  input("completedAt").value = "2026-01-03T12:00:00";
  input("externalReference").value = "original-bank";
  await act(async () => input("paymentAndNoRefundVerified").click());
  await act(async () => button("complete")!.click());
  await until(() => expect(button("complete")).toBeNull());
  await until(() => expect(container.textContent).toContain("original-bank"));
  expect(container.querySelector("details")?.textContent).toContain("confirming-operator");
  expect(container.innerHTML).not.toContain(recipient.details);
  expect(operations).toEqual([expect.stringMatching(/withdrawal\/complete$/)]);
  expect(container.querySelector("[role=alert]")).toBeNull();
});

it("payoutVisibility: only a matching assignment opens the proof form; refusal clears sensitive details", async () => {
  let assignedTo = "someone-else";
  const posted: unknown[] = [];
  network.mockImplementation(async (input, init) => {
    const { pathname } = path(input);
    if (pathname.endsWith("/payouts")) return response({ items: [payout], nextCursor: null });
    if (pathname.endsWith("/claim")) return response({ ...payout, status: "processing", assignedTo, recipient,
      executionMethod: "manual", provider: "manual",
      audit: [{ at: date, actorId: "owner", status: "requested" }, { at: date, actorId: assignedTo, status: "processing" }] });
    posted.push(postedBody(init));
    return response({ error: { code: "FORBIDDEN", message: "Access changed" } }, 403);
  });
  const open = async () => {
    await act(async () => root.render(<PayoutRequests key={assignedTo} {...{ workspaceId, projectId, userId }} />));
    await until(() => expect(button("claim")).not.toBeNull());
    await act(async () => button("claim")!.click());
  };
  await open();
  await until(() => expect(container.querySelector("[role=alert]")).not.toBeNull());
  expect(container.textContent).not.toContain(recipient.details);
  assignedTo = userId;
  await open();
  await until(() => expect(container.textContent).toContain(recipient.details));
  expect(container.querySelector("details")?.textContent).toContain(`Processing · ${userId}`);
  expect(container.textContent).toContain("Method: manual / manual");
  const input = (name: string) => container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  input("completedAt").value = "2026-01-03T12:00:00";
  input("externalReference").value = "external-proof";
  expect(button("complete")!.disabled).toBe(true);
  await act(async () => input("paymentAndNoRefundVerified").click());
  await act(async () => { button("complete")!.click(); button("complete")?.click(); });
  await until(() => expect(container.textContent).not.toContain(recipient.details));
  expect(posted).toEqual([{ amountMinor: payout.amountMinor, currency: "RUB", completedAt: "2026-01-03T12:00:00.000Z",
    externalReference: "external-proof", paymentAndNoRefundVerified: true, idempotencyKey }]);
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
});

function edit(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("payoutVisibility: editing amount or recipient invalidates the previously reviewed withdrawal", async () => {
  const posted: unknown[] = [];
  await openWallet(async (url, init) => {
    if (url.pathname.endsWith("/wallet")) return response({ balances: [balance], categories: [],
      ...(url.searchParams.has("editRecipient") && { recipient }) });
    posted.push(postedBody(init));
    return response({ ...payout, amountMinor: "350" });
  });
  await until(() => expect(button("withdraw")).not.toBeNull());
  await act(async () => button("withdraw")!.click());
  await until(() => expect(container.querySelector("textarea")?.value).toBe(recipient.details));
  const field = (name: string) => container.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  const confirm = field("confirmed");
  const submit = confirm.form!.querySelector<HTMLButtonElement>("button[type=submit]")!;
  edit(field("amount"), "1");
  for (const [name, value] of [["amount", "3,50"], ["name", "Updated payee"], ["details", "Updated transfer"]] as const) {
    act(() => confirm.click());
    expect(submit.disabled).toBe(false);
    edit(field(name), value);
    expect(confirm.checked).toBe(false);
    expect(submit.disabled).toBe(true);
    await act(async () => submit.click());
  }
  expect(posted).toEqual([]);
  act(() => confirm.click());
  await act(async () => submit.click());
  await until(() => expect(container.textContent).toContain("Request recorded"));
  expect(posted).toEqual([{ amountMinor: "350", currency: "RUB", idempotencyKey,
    recipient: { name: "Updated payee", details: "Updated transfer" } }]);
});

it("payoutVisibility: an unrelated receipt cannot confirm the request or discard its replay key", async () => {
  let wrongProject = true;
  const attempts = await loseWithdrawalResponse(() => response(wrongProject ? { ...payout, projectId: "other" } : payout));
  await act(async () => retryButton()!.click());
  await until(() => expect(retryButton()?.disabled).toBe(false));
  expect(container.textContent).not.toContain("Request recorded");
  wrongProject = false;
  await act(async () => retryButton()!.click());
  await until(() => expect(container.textContent).toContain("Request recorded"));
  expect(attempts).toEqual([attempts[0], attempts[0], attempts[0]]);
});

it("payoutVisibility: same-filter refresh cancels a late claim and discards its recipient", async () => {
  const late = Promise.withResolvers<Response>();
  let claimSignal: AbortSignal | null | undefined;
  network.mockImplementation(async (input, init) => {
    if (path(input).pathname.endsWith("/claim")) {
      claimSignal = init?.signal;
      return late.promise;
    }
    return response({ items: [payout], nextCursor: null });
  });
  await act(async () => root.render(<PayoutRequests {...{ workspaceId, projectId, userId }} />));
  await until(() => expect(button("claim")).not.toBeNull());
  await act(async () => button("claim")!.click());
  await until(() => expect(claimSignal?.aborted).toBe(false));
  await act(async () => container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
  await until(() => expect(claimSignal?.aborted).toBe(true));
  await until(() => expect(button("claim")?.disabled).toBe(false));
  await act(async () => late.resolve(response({ ...payout, status: "processing", assignedTo: userId, recipient })));
  expect(container.textContent).not.toContain(recipient.details);
  expect(button("complete")).toBeNull();
});

it("payoutVisibility: changed bank evidence and rejection require a fresh operator confirmation", async () => {
  const processing = { ...payout, status: "processing", assignedTo: userId };
  network.mockImplementation(async () => response({ items: [processing], nextCursor: null }));
  await act(async () => root.render(<PayoutRequests {...{ workspaceId, projectId, userId }} />));
  await until(() => expect(button("complete")).not.toBeNull());
  const field = (name: string) => container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  for (const [confirm, action, name, value] of [
    ["paymentAndNoRefundVerified", "complete", "completedAt", "2026-01-03T12:30"],
    ["paymentAndNoRefundVerified", "complete", "externalReference", "revised-bank-reference"],
    ["transferNotExecutedVerified", "reject", "reason", "Bank declined"],
  ] as const) {
    act(() => field(confirm).click());
    expect(button(action)?.disabled).toBe(false);
    edit(field(name), value);
    expect(field(confirm).checked).toBe(false);
    expect(button(action)?.disabled).toBe(true);
  }
  expect(network.mock.calls.every(([, options]) => options?.method === "GET")).toBe(true);
});

it("historyPages: show the assignee and revisit the previous payout page without opening someone else's claim", async () => {
  network.mockImplementation(async input => {
    const cursor = path(input).searchParams.get("cursor");
    return response({ items: [{ ...payout, id: cursor ?? "first", status: "processing", assignedTo: "another-operator" }],
      nextCursor: cursor === "third" ? null : cursor ? "third" : "second" });
  });
  await act(async () => root.render(<PayoutRequests {...{ workspaceId, projectId, userId }} />));
  await until(() => expect(container.textContent).toContain("Request first"));
  expect(container.textContent).toContain("another-operator");
  expect(button("complete")).toBeNull();
  expect(button("claim")).toBeNull();
  for (const [direction, id] of [["Next page", "second"], ["Next page", "third"], ["Previous page", "second"]]) {
    await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === direction)!.click());
    await until(() => expect(container.textContent).toContain(`Request ${id}`));
  }
  await act(async () => container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
  await until(() => expect(container.textContent).toContain("Request first"));
  expect(container.textContent).not.toContain("Previous page");
});

it("historyPages: commission history goes back one cursor at a time and clears the trail on a new filter", async () => {
  await openWallet(async () => response({ balances: [balance], categories: [] }));
  const items = (id: string) => [{ id, programId: "alpha", programName: "Alpha", ruleId: null, eventId: null,
    createdAt: date, disbursedAt: null, currency: "RUB", type: "cash", status: "approved",
    originalMinor: "200", adjustedMinor: "0", netMinor: "200" }];
  const fetchPage = async (input: Parameters<typeof fetch>[0]) => {
    const query = path(input).searchParams;
    const cursor = query.get("cursor");
    return response({ items: items(cursor ?? query.get("status") ?? "first"),
      nextCursor: cursor === "third" ? null : cursor ? "third" : "second" });
  };
  await until(() => expect(container.textContent).toContain("No matching commissions"));
  const status = container.querySelector<HTMLSelectElement>('select:has(option[value="approved"])')!;
  network.mockImplementation(fetchPage);
  const filter = (value: string) => act(() => {
    status.value = value;
    status.dispatchEvent(new Event("change", { bubbles: true }));
  });
  filter("approved");
  await until(() => expect(container.textContent).toContain("ID: approved"));
  for (const [direction, id] of [["Next page", "second"], ["Next page", "third"], ["Previous page", "second"]]) {
    await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === direction)!.click());
    await until(() => expect(container.textContent).toContain(`ID: ${id}`));
  }
  filter("");
  await until(() => expect(container.textContent).toContain("ID: first"));
  expect(container.textContent).not.toContain("Previous page");
});

it("withdrawalAdvice: the transfer details field describes manual processing and what not to share", async () => {
  await openWallet(async () => response({ balances: [balance], categories: [] }));
  await until(() => expect(button("withdraw")).not.toBeNull());
  await act(async () => button("withdraw")!.click());
  await until(() => expect(container.querySelector("textarea[name=details]")).not.toBeNull());
  const description = container.querySelector("textarea[name=details]")!.getAttribute("aria-describedby");
  const advice = document.getElementById(description!)?.textContent;
  expect(advice).toMatch(/PIN.*CVV.*password.*verification code/i);
  expect(advice).toMatch(/manual/i);
  expect(advice).toMatch(/not.*bank/i);
});

it("a resolved wallet refusal denies the portal even when the wallet closes before observer notification", async () => {
  const reply = Promise.withResolvers<Response>();
  await openWallet(() => reply.promise);
  const wallet = button("wallet")!;
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    await act(async () => reply.resolve(response({ error: { code: "FORBIDDEN", message: "Refused" } }, 403)));
    await act(async () => wallet.click());
    expect(container.textContent).toContain("Access changed");
    expect(button("wallet")).toBeNull();
    expect(container.textContent).not.toContain("Shop");
  } finally {
    vi.useRealTimers();
  }
});

it("returns to the filtered first page when approval invalidates a previous commission cursor", async () => {
  await openWallet(async () => response({ balances: [balance], categories: [] }));
  await until(() => expect(container.textContent).toContain("No matching commissions"));
  const status = container.querySelector<HTMLSelectElement>('select:has(option[value="pending_disbursal"])')!;
  const requests: string[] = [];
  let approved = false;
  network.mockImplementation(async input => {
    const query = path(input).searchParams;
    const cursor = query.get("cursor");
    requests.push(`${query.get("status")}:${cursor ?? "first"}`);
    if (approved && cursor === "second")
      return response({ error: { code: "BAD_REQUEST", message: "History changed" } }, 400);
    return response({ items: [{ id: cursor ?? (approved ? "remaining" : "anchor"), programId: "alpha", programName: "Alpha",
      ruleId: null, eventId: null, createdAt: date, disbursedAt: null, currency: "RUB", type: "cash",
      status: "pending_disbursal", originalMinor: "200", adjustedMinor: "0", netMinor: "200" }],
      nextCursor: cursor === "third" ? null : cursor ? "third" : "second" });
  });
  act(() => {
    status.value = "pending_disbursal";
    status.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const clickPage = (title: string) => act(() => [...container.querySelectorAll("button")].find(b => b.textContent === title)!.click());
  await until(() => expect(container.textContent).toContain("ID: anchor"));
  for (const id of ["second", "third"]) {
    clickPage("Next page");
    await until(() => expect(container.textContent).toContain(`ID: ${id}`));
  }
  approved = true;
  clickPage("Previous page");
  await until(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("First page"));
  clickPage("First page");
  await until(() => expect(container.textContent).toContain("ID: remaining"));
  expect(requests).toEqual(["first", "second", "third", "second", "first"].map(id => `pending_disbursal:${id}`));
  expect(container.textContent).not.toContain("Previous page");
});
