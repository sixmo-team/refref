// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ConsoleInvite, inviteRefcode } from "./components/console-invite";

vi.hoisted(() => vi.stubEnv("VITE_CONSOLE_INVITE_ENABLED", "true"));
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ["refref-refcode", "refref_handle"]) document.cookie = `${key}=; Max-Age=0; Path=/`;
});

it("consoleInvite: only the verified classic query component can survive a Console redirect", () => {
  expect(inviteRefcode("?to=https://else.test&refcode=ABC123&sub=other")).toBe("abc123");
  for (const query of ["?refcode=abc&refcode=xyz", "?refcode=health", "?refcode=%zz", "?refref_handle=abc", "?refcode=a/b"])
    expect(inviteRefcode(query)).toBeUndefined();
});

it("consoleInvite: remember the query in this shell only, prefer it to cookie, and abort on scope loss", async () => {
  document.cookie = "refref-refcode=older; Path=/";
  document.cookie = "refref_handle=unrelated; Path=/";
  const requests: RequestInit[] = [];
  // Hold transport open: no service result can authorize the opt-in or write a cookie.
  vi.stubGlobal("fetch", (_url: URL, init: RequestInit) => {
    const { promise, reject } = Promise.withResolvers<Response>();
    requests.push(init);
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    return promise;
  });
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    const render = (search: string, userId = "one") => act(async () => {
      root.render(<ConsoleInvite userId={userId} workspaceId="alpha" search={search} />);
    });
    await render("?refcode=FRESH");
    await render("");
    expect(requests).toEqual([]);
    expect(document.cookie).toContain("refref-refcode=older");
    await act(async () => element.querySelector("button")!.click());
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({ body: '{"refcode":"fresh"}', credentials: "include", redirect: "error",
      headers: { "X-RefRef-User": "one" } });
    await render("", "two");
    expect(requests[0]!.signal!.aborted).toBe(true);
    await act(async () => element.querySelector("button")!.click());
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]!.body).toBe('{"refcode":"older"}');
    expect(document.cookie).not.toContain("fresh");
  } finally { await act(async () => root.unmount()); }
  expect(requests[1]!.signal!.aborted).toBe(true);
});
