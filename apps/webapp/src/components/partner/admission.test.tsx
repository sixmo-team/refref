// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { PartnerAdmission } from "./admission";

vi.mock("@tanstack/react-router", () => ({ useRouteContext: () => "shop" }));

const path = "/apps/v1/workspaces/shop/projects/store/partner/programs/rewards";
const initial = {
  programId: "rewards", name: "Shop rewards", version: 1, mode: "frozen", status: "active",
  startDate: null, endDate: null, current: true, enabled: true, fingerprint: "a".repeat(64),
  economics: { currency: "RUB" }, effectiveRules: [], termsId: "first", body: "Original. ".repeat(25),
  publishedAt: "2026-01-02T00:00:00.000Z",
};
const host = document.createElement("div");
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let root: Root;

async function render(live: boolean) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <PartnerAdmission programId="rewards" projectId="store" userId="editor" live={live}
        checking={false} onDenied={() => root.render(null)} />
    </QueryClientProvider>,
  ));
  await waitFor(() => expect(host.querySelector("#partner-body")).not.toBeNull());
}

async function waitFor(check: () => void) {
  await vi.waitFor(async () => {
    // Flush Query's scheduled observer notifications in React's act scope (ES2022).
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 0)));
    check();
  });
}

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  vi.unstubAllGlobals();
});

function edit(value: string, id = "partner-body") {
  const field = host.querySelector<HTMLTextAreaElement | HTMLInputElement>(`#${id}`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("binds review to the edited text and server revision, and reloads a conflict without resubmitting", async () => {
  let snapshot = initial;
  const attempts: unknown[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === `${path}/settings`) return Response.json(snapshot);
    if (url.pathname !== `${path}/terms`) throw new Error("Unexpected request");
    attempts.push(await new Response(init.body).json());
    snapshot = { ...initial, termsId: "second", fingerprint: "b".repeat(64), body: "Revised. ".repeat(30) };
    return Response.json({ error: { code: "CONFLICT", message: "Updated" } }, { status: 409 });
  });
  await render(true);
  const review = () => host.querySelector<HTMLInputElement>("#review-partner-rules")!;
  const publish = () => host.querySelector<HTMLButtonElement>("#publish-partner-rules")!;
  act(() => review().click());
  expect(publish().disabled).toBe(false);
  edit(`  ${"x".repeat(199)}  `);
  expect(review().checked).toBe(false);
  expect(publish().disabled).toBe(true);
  const body = "x".repeat(200);
  edit(` ${body} `);
  act(() => review().click());
  await act(async () => { publish().click(); publish().click(); });
  await waitFor(() => expect(host.textContent).toContain("second"));
  expect(attempts).toEqual([{ body, termsFingerprint: initial.fingerprint, expectedTermsId: "first", confirmReviewedRules: true }]);
  expect(review().checked).toBe(false);
  expect(publish().disabled).toBe(true);
});

it("never offers public links in Sandbox and hides all settings on a refused write", async () => {
  vi.stubGlobal("fetch", async (url: URL) => url.pathname === `${path}/settings`
    ? Response.json(initial)
    : Response.json({ error: { code: "FORBIDDEN", message: "Refused" } }, { status: 403 }));
  await render(false);
  expect(host.querySelector('a[href*="participant-portal"]')).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("#toggle-partner-enrollment")!.click());
  await waitFor(() => expect(host.querySelector("form")).toBeNull());
  expect(host.textContent).not.toContain(initial.name);
});

it("enrolls without accepting terms and changes the issued code only after confirmation by ID", async () => {
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === `${path}/settings`) return Response.json({ ...initial, enabled: false });
    writes.push([url.pathname, new Headers(init.headers).get("X-RefRef-User"), await new Response(init.body).json()]);
    return Response.json(url.pathname === `${path}/enroll`
      ? { participantId: "person", codeId: "key", code: "my-code", isActive: true }
      : { codeId: "key", isActive: false });
  });
  await render(true);
  edit("partner", "enroll-account");
  edit("  receipt  ", "enroll-proof");
  const form = host.querySelector("#enroll-account")!.closest("form")!;
  const check = form.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  act(() => check.click());
  edit("  signed receipt  ", "enroll-proof");
  expect(check.checked).toBe(false);
  act(() => check.click());
  await act(async () => form.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
  await waitFor(() => expect(host.textContent).toContain("my-code"));
  expect(host.querySelector<HTMLInputElement>("#enroll-account")!.value).toBe("");
  expect(host.querySelector<HTMLTextAreaElement>("#enroll-proof")!.value).toBe("");
  expect(check.checked).toBe(false);
  const controls = host.querySelector<HTMLInputElement>("#partner-code-id")!;
  expect(controls.value).toBe("key");
  const buttons = () => controls.closest("section")!.querySelectorAll("button");
  act(() => buttons()[1]!.click());
  expect(writes).toEqual([[`${path}/enroll`, "editor", {
    ownerUserId: "partner", evidence: "signed receipt", externalOwnershipVerified: true,
  }]]);
  await act(async () => buttons()[0]!.click());
  await waitFor(() => expect(writes[1]).toEqual([
    "/apps/v1/workspaces/shop/projects/store/partner/codes/key", "editor", { isActive: false },
  ]));
  expect(writes).toHaveLength(2);
});

it("checks both inclusive enrollment boundaries when a suspended tab returns", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = Date.UTC(2026, 2, 1);
    const end = start + 86_400_000;
    vi.setSystemTime(start - 60_000);
    vi.stubGlobal("fetch", async () => Response.json({ ...initial,
      startDate: new Date(start).toISOString(), endDate: new Date(end).toISOString() }));
    await render(true);
    const join = () => host.querySelector('a[href$="/join/rewards"]');
    expect(join()).toBeNull();
    for (const time of [start, end, end + 1]) {
      vi.setSystemTime(time);
      act(() => { window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
      expect(!!join()).toBe(time <= end);
    }
  } finally {
    vi.useRealTimers();
  }
});
