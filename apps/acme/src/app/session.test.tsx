// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { paymentInputSchema } from "@/lib/refref-server";
import DashboardPage from "./dashboard/page";
import PurchasePage from "./purchase/page";

function purchaseOrder({ init }: { init: RequestInit }) {
  assert(typeof init.body === "string");
  return paymentInputSchema.parse(JSON.parse(init.body));
}

function store() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const location = { replace: vi.fn(), reload: vi.fn() };
  vi.stubGlobal("location", location);
  const alert = vi.fn();
  vi.stubGlobal("alert", alert);
  const requests: { url: string; init: RequestInit; reply: (response: Response) => void }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/me") return Response.json({
      user: { id: "buyer", name: "Buyer", email: "buyer@example.test" }, storageBonusMb: 0,
    });
    const { promise, resolve } = Promise.withResolvers<Response>();
    requests.push({ url, init, reply: resolve });
    return promise;
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    document.body.replaceChildren();
    sessionStorage.clear();
  });
  const click = (id: string) => act(() => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
  return { root, click, requests, location, alert };
}

it("retries the same invoice after a failure or a receipt delivered to a retired page", async () => {
  const { root, click, requests, location, alert } = store();
  await act(async () => root.render(<PurchasePage />));
  click("purchase-pro");
  click("purchase-basic");
  expect(requests).toHaveLength(1);
  const order = purchaseOrder(requests[0]!);
  expect(order.planId).toBe("pro");
  await act(async () => requests[0]!.reply(new Response(null, { status: 503 })));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Pro Plan");
  click("purchase-pro");
  const receipt = { success: true, invoiceId: `acme-invoice:${order.requestId}`, eventId: "event" };
  window.dispatchEvent(new Event("pagehide"));
  await act(async () => requests[1]!.reply(Response.json(receipt)));
  expect(alert).not.toHaveBeenCalled();
  expect(location.replace).not.toHaveBeenCalled();
  await act(async () => root.render(<PurchasePage key="return" />));
  click("purchase-pro");
  expect(requests.map(purchaseOrder)).toEqual([order, order, order]);
  await act(async () => requests[2]!.reply(Response.json(receipt)));
  expect(alert).toHaveBeenCalledOnce();
  expect(location.replace).toHaveBeenCalledWith("/dashboard");
});

it("allows one logout at a time and reloads a stale dashboard instead of logging out another account", async () => {
  const { root, click, requests, location } = store();
  await act(async () => root.render(<DashboardPage />));
  click("acme-logout-button");
  click("acme-logout-button");
  expect(requests.map(({ url }) => url)).toEqual(["/api/logout"]);
  expect(new Headers(requests[0]!.init.headers).get("X-Acme-User")).toBe("buyer");
  await act(async () => requests[0]!.reply(new Response(null, { status: 503 })));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Logout");
  click("acme-logout-button");
  await act(async () => requests[1]!.reply(new Response(null, { status: 409 })));
  expect(location.reload).toHaveBeenCalledOnce();
  expect(location.replace).not.toHaveBeenCalled();
});
