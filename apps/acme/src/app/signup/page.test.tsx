// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import SignupPage from "./page";

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = "refref_handle=; Path=/; Max-Age=0";
  document.body.replaceChildren();
});

it.each([503, 201])("withdraws only on uncheck, not on signup or navigation (HTTP %i)", async (status) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const location = Object.assign(new URL("http://localhost:3003/signup?refref_handoff=first"), { replace: vi.fn() });
  vi.stubGlobal("location", location);
  const capture = vi.fn(async (_signal: AbortSignal) => {
    document.cookie = "refref_handle=accepted; Path=/";
    location.search = "";
  });
  vi.stubGlobal("RefRefAttribution", { capture });
  const submit = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}, { status }));
  vi.stubGlobal("fetch", submit);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(() => root.render(<SignupPage />));
    const form = document.querySelector("form")!;
    const checkbox = form.querySelector<HTMLInputElement>("[name=referralConsent]")!;
    form.querySelector<HTMLInputElement>("[name=name]")!.value = "Test";
    form.querySelector<HTMLInputElement>("[name=email]")!.value = "test@example.test";
    form.querySelector<HTMLInputElement>("[name=password]")!.value = "synthetic";
    await act(() => checkbox.click());
    await act(() => form.requestSubmit());
    const grant = capture.mock.calls[0]![0];
    const request = submit.mock.calls[0]![1];
    expect(JSON.parse(String(request.body))).toMatchObject({ referralConsent: true });
    expect(new Headers(request.headers).has("X-Acme-Skip-Handle")).toBe(false);
    expect(grant.aborted).toBe(false);
    expect(document.cookie).toBe("refref_handle=accepted");
    if (status === 503) {
      await act(() => checkbox.click());
      expect(grant.aborted).toBe(true);
      expect(submit).toHaveBeenCalledOnce();
    } else {
      expect(location.replace).toHaveBeenCalledWith("/dashboard");
    }
  } finally {
    await act(() => root.unmount());
  }
  if (status === 201) expect(capture.mock.calls[0]![0].aborted).toBe(false);
});
