// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import SignupPage from "./page";
import LoginPage from "../login/page";

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = "refref_handle=; Path=/; Max-Age=0";
  document.body.replaceChildren();
});

it.each([503, 201])("withdraws only on uncheck, not on signup or navigation (HTTP %i)", async (status) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const location = Object.assign(new URL("http://localhost:3003/signup?refref_handoff=first"), { replace: vi.fn() });
  vi.stubGlobal("location", location);
  const capture = vi.fn<(signal: AbortSignal) => Promise<void>>(async () => {
    document.cookie = "refref_handle=accepted; Path=/";
    location.search = "";
  });
  vi.stubGlobal("RefRefAttribution", { capture });
  const submit = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(Response.json({ success: status === 201 }, { status }));
  vi.stubGlobal("fetch", submit);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<SignupPage />));
    const form = document.querySelector("form")!;
    const checkbox = form.querySelector<HTMLInputElement>("[name=referralConsent]")!;
    form.querySelector<HTMLInputElement>("[name=name]")!.value = "Test";
    form.querySelector<HTMLInputElement>("[name=email]")!.value = "test@example.test";
    form.querySelector<HTMLInputElement>("[name=password]")!.value = "synthetic";
    await act(async () => checkbox.click());
    await act(async () => form.requestSubmit());
    const grant = capture.mock.calls[0]![0];
    const request = submit.mock.calls[0]![1];
    expect(await new Response(request.body).json()).toMatchObject({ referralConsent: true });
    expect(new Headers(request.headers).has("X-Acme-Skip-Handle")).toBe(false);
    expect(grant.aborted).toBe(false);
    expect(document.cookie).toBe("refref_handle=accepted");
    if (status === 503) {
      await act(async () => checkbox.click());
      expect(grant.aborted).toBe(true);
      expect(submit).toHaveBeenCalledOnce();
    } else {
      expect(location.replace).toHaveBeenCalledWith("/dashboard");
    }
  } finally {
    await act(async () => root.unmount());
  }
  if (status === 201) expect(capture.mock.calls[0]![0].aborted).toBe(false);
});

it("can retry login without touching an existing referral or sending signup fields", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const location = Object.assign(new URL("http://localhost:3003/login?refref_handoff=first"), { replace: vi.fn() });
  vi.stubGlobal("location", location);
  document.cookie = "refref_handle=existing; Path=/";
  const submit = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "Invalid email or password" }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal("fetch", submit);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<LoginPage />));
    const form = document.querySelector("form")!;
    form.querySelector<HTMLInputElement>("[name=email]")!.value = "test@example.test";
    form.querySelector<HTMLInputElement>("[name=password]")!.value = "first";
    await act(async () => form.requestSubmit());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Invalid email or password");
    expect(location.replace).not.toHaveBeenCalled();
    form.querySelector<HTMLInputElement>("[name=password]")!.value = "second";
    await act(async () => form.requestSubmit());
    const [url, options] = submit.mock.calls[1]!;
    expect(url).toBe("/api/login");
    expect(await new Response(options?.body).json()).toEqual({ email: "test@example.test", password: "second" });
    expect(new Headers(options?.headers).has("X-Acme-Skip-Handle")).toBe(false);
    expect(document.cookie).toBe("refref_handle=existing");
    expect(location.replace).toHaveBeenCalledWith("/dashboard");
  } finally {
    await act(async () => root.unmount());
  }
});

it("does not submit a retired signup after referral capture settles", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", new URL("http://localhost:3003/signup?refref_handoff=delayed"));
  const capture = Promise.withResolvers<void>();
  const started = vi.fn(() => capture.promise);
  vi.stubGlobal("RefRefAttribution", { capture: started });
  const submit = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", submit);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<SignupPage />));
  const form = document.querySelector("form")!;
  form.querySelector<HTMLInputElement>("[name=name]")!.value = "Test";
  form.querySelector<HTMLInputElement>("[name=email]")!.value = "test@example.test";
  form.querySelector<HTMLInputElement>("[name=password]")!.value = "test-password";
  await act(async () => form.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  await act(async () => form.requestSubmit());
  expect(started).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  await act(async () => capture.resolve());
  expect(submit).not.toHaveBeenCalled();
});

it("retires the old login on pagehide, rejects false success and accepts one retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const replace = vi.fn();
  vi.stubGlobal("location", { replace });
  const first = Promise.withResolvers<Response>();
  const submit = vi.fn<typeof fetch>().mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(Response.json({ success: false }))
    .mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal("fetch", submit);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<LoginPage />));
    const form = document.querySelector("form")!;
    form.querySelector<HTMLInputElement>("[name=email]")!.value = "test@example.test";
    form.querySelector<HTMLInputElement>("[name=password]")!.value = "test-password";
    await act(async () => { form.requestSubmit(); form.requestSubmit(); });
    expect(submit).toHaveBeenCalledOnce();
    await act(async () => { window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })); });
    expect(submit.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    await act(async () => form.requestSubmit());
    await act(async () => first.resolve(Response.json({ success: true })));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Login failed");
    expect(replace).not.toHaveBeenCalled();
    await act(async () => form.requestSubmit());
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/try again/i);
    await act(async () => form.requestSubmit());
    expect(replace).toHaveBeenCalledExactlyOnceWith("/dashboard");
  } finally {
    await act(async () => root.unmount());
  }
});
