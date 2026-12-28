// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import type { AuthAppConfig } from "@refref/types";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthRouter } from "./router";

// The client reads Vite flags and can capture fetch at module initialization.
const network = vi.hoisted(() => {
  vi.stubEnv("VITE_ENABLE_MAGIC_LINK_AUTH", "true");
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  return fetch;
});

const app = "https://console.example.test";
const join = `${app}/participant-portal/join/prog_1`;
const invite = "/accept-invitation/inv_1";
const email = "ada+invite@example.test";
const magicOnly = { magicLink: true, password: false, google: false, signUp: false };
const passwordOnly = { magicLink: false, password: true, google: false, signUp: true };
const verificationKey = "better-auth-ui.verify-email";
const corrected = "corrected@example.test";
const password = "synthetic-password";
const posts: { url: URL; body: unknown }[] = [];
let responseStatus = 200;
let root: Root;
let container: HTMLElement;
let closeHistory: () => void;

beforeAll(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false, media, addEventListener() {}, removeEventListener() {},
  }));
  vi.stubGlobal("scrollTo", vi.fn());
  Reflect.set(Element.prototype, "getAnimations", () => []);
  // Exercise the real Better Auth client; only the network boundary is local.
  network.mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/api/auth/get-session") return Response.json(null);
    if (request.method !== "POST") throw new Error("Unexpected auth request");
    posts.push({ url, body: await request.json() });
    if (url.pathname === "/api/auth/sign-in/email")
      return Response.json({ code: "EMAIL_NOT_VERIFIED", message: "Verify your email" }, { status: 403 });
    if (url.pathname === "/api/auth/sign-up/email")
      return Response.json({ token: null, user: { id: "test-user", name: "Ada", email: corrected, emailVerified: false } });
    if (url.pathname === "/api/auth/reset-password" && responseStatus === 400)
      return Response.json({ code: "INVALID_TOKEN", message: "Invalid token" }, { status: 400 });
    return Response.json(responseStatus === 200 ? { status: true } : {
      code: "USER_NOT_FOUND", message: `Unknown address: ${email}`,
    }, { status: responseStatus });
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  closeHistory();
  posts.length = 0;
  responseStatus = 200;
  vi.restoreAllMocks();
  sessionStorage.clear();
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function open(path: string, signInMethods: AuthAppConfig["signInMethods"], strict = false) {
  window.history.replaceState(null, "", path);
  const router = createAuthRouter({ appURL: app, trustedOrigins: [app], signInMethods });
  closeHistory = () => router.history.destroy();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await router.load();
  await act(async () => root.render(strict ? <StrictMode><RouterProvider router={router} /></StrictMode> : <RouterProvider router={router} />));
  return router;
}

const buttons = () => [...container.querySelectorAll("button")];
const magic = () => buttons().find((button) => /email me a sign-in link/i.test(button.textContent));
const emailField = () => container.querySelector<HTMLInputElement>('input[type="email"]')!;

async function typeInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const typeEmail = (address: string) => typeInput(emailField(), address);
const submit = () => act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
const follow = (path: string) => act(async () => container.querySelector<HTMLAnchorElement>(`a[href^="${path}"]`)!.click());

async function submitPassword() {
  const name = container.querySelector<HTMLInputElement>('input[name="name"]');
  if (name) await typeInput(name, "Ada");
  for (const field of container.querySelectorAll<HTMLInputElement>('input[type="password"]'))
    await typeInput(field, password);
  await submit();
}

function denyStorage() {
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("Storage denied", "SecurityError");
  });
}

it.each(["true", "false"])("sourceOffer: signed-out access uses only the approved Console (flag %s)", async flag => {
  const previous = import.meta.env.VITE_REFREF_SOURCE_OFFER;
  try {
    vi.stubEnv("VITE_REFREF_SOURCE_OFFER", flag);
    await open("/sign-in", passwordOnly);
    const source = [...container.querySelectorAll("a")].find(a => a.textContent === "Corresponding source");
    if (flag === "true") expect(source?.href).toBe("https://console.example.test/source/");
    else expect(source).toBeUndefined();
  } finally { vi.stubEnv("VITE_REFREF_SOURCE_OFFER", previous); }
});
describe.each(["/sign-in", invite])("methodMatrix %s", (path) => {
  for (const signUp of [true, false]) {
    it.each([
      [true, false, false], [false, true, false], [false, false, true],
      [true, true, false], [true, false, true], [false, true, true], [true, true, true],
    ])(`signUp=${signUp} password=%s magic=%s google=%s`, async (password, magicLink, google) => {
      await open(path, { signUp, password, magicLink, google });
      expect(container.querySelectorAll('input[type="email"]')).toHaveLength(password || magicLink ? 1 : 0);
      expect(!!container.querySelector('input[type="password"]')).toBe(password);
      expect(!!magic()).toBe(magicLink);
      expect(buttons().some((button) => /Google/.test(button.textContent))).toBe(google);
      expect(!!container.querySelector('a[href^="/forgot-password"]')).toBe(password);
      expect(!!container.querySelector('a[href^="/sign-up"]') ||
        buttons().some((button) => /create one/i.test(button.textContent))).toBe(password && signUp);
      expect(posts).toEqual([]);
    });
  }
});

it.each([200, 404, 503])("requests a link without disclosing account or delivery state (%s)", async (status) => {
  responseStatus = status;
  const logs = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
  await open(`/sign-in?redirectTo=${encodeURIComponent(join)}`, magicOnly);
  await typeEmail("not-an-address");
  expect(magic()!.disabled).toBe(true);
  await typeEmail(email);
  const before = window.location.href;
  await act(async () => magic()!.click());
  const callbackURL = `${location.origin}/callback?redirectTo=${btoa(join).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_")}`;
  expect(posts).toHaveLength(1);
  expect(posts[0]!.url.pathname + posts[0]!.url.search).toBe("/api/auth/sign-in/magic-link");
  expect(posts[0]!.body).toEqual({ email, callbackURL, errorCallbackURL: callbackURL, newUserCallbackURL: callbackURL });
  expect(container.querySelector('[role="status"]')?.textContent).toMatch(/check your inbox/i);
  expect(container.textContent).not.toContain(email);
  expect(window.location.href).toBe(before);
  expect(window.location.href).not.toMatch(/ada|token/i);
  for (const log of logs) expect(log.mock.calls.flat().map(String).join(" ")).not.toContain(email);
  expect(buttons().some((button) => button.disabled && /\d+ s/.test(button.textContent))).toBe(true);
});

it.each([true, false])("keeps the invitation address locked and out of returns (password=%s)", async (password) => {
  await open(`${invite}#email=${encodeURIComponent(email)}`, { ...magicOnly, password });
  expect(location.pathname + location.search + location.hash).toBe(invite);
  expect(emailField().readOnly).toBe(true);
  expect(emailField().value).toBe(email);
  await act(async () => magic()!.click());
  const callbackURL = location.origin + invite;
  expect(posts.map(({ body }) => body)).toEqual([
    { email, callbackURL, errorCallbackURL: callbackURL, newUserCallbackURL: callbackURL },
  ]);
  for (const link of container.querySelectorAll("a")) expect(link.href).not.toContain("ada");
});

it("uses only the shared password email, never the password or an unsafe return", async () => {
  await open("/sign-in?redirectTo=https%3A%2F%2Fforeign.test%2Fx&token=secret", { ...magicOnly, password: true });
  expect(location.href).not.toMatch(/foreign|token|secret/i);
  await typeEmail(email);
  await act(async () => magic()!.click());
  const callbackURL = `${location.origin}/callback`;
  expect(posts.map(({ body }) => body)).toEqual([
    { email, callbackURL, errorCallbackURL: callbackURL, newUserCallbackURL: callbackURL },
  ]);
});

it("consumes a legacy prefill once and handles throttling without echoing the server message", async () => {
  responseStatus = 429;
  await open(`/sign-in?email=${encodeURIComponent(email)}`, magicOnly);
  expect(emailField().value).toBe(email);
  expect(location.pathname + location.search + location.hash).toBe("/sign-in");
  await act(async () => magic()!.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/wait a minute/i);
  expect(container.textContent).not.toContain(email);
  expect(posts).toHaveLength(1);
});

it("does not offer password verification in a passwordless build", async () => {
  await open("/check-email", magicOnly);
  expect(container.querySelector("form")).toBeNull();
  expect(container.querySelector('a[href^="/sign-in"]')).not.toBeNull();
});

it("programReturn: a successful password response starts just one navigation through the checked callback", async () => {
  const router = await open(`/sign-in?redirectTo=${encodeURIComponent(join)}`, passwordOnly);
  await typeEmail(email);
  const callback = `${location.origin}/callback?redirectTo=${btoa(join).replace(/=+$/, "")}`;
  const destinations: string[] = [];
  const record = (url: string | URL) => { destinations.push(String(url)); };
  // jsdom cannot leave the document. Observe both browser and SPA navigations
  // while the first document request is still in flight.
  const current = window.location;
  vi.spyOn(window, "location", "get").mockReturnValue({
    ...current, get href() { return current.href; }, set href(url) { record(url); },
    assign: record, replace: record,
  });
  router.subscribe("onBeforeNavigate", ({ toLocation }) => record(toLocation.href));
  network.mockImplementationOnce(async (input, init) => {
    const body: unknown = await new Request(input, init).json();
    expect(body).toMatchObject({ callbackURL: callback });
    return Response.json({ redirect: true, url: callback, user: { id: "verified", email } });
  });
  await submitPassword();
  expect(destinations).toEqual([callback]);
});

it("offers recovery instead of hanging when the verification request loses its connection", async () => {
  network.mockRejectedValueOnce(new TypeError("private transport diagnostic"));
  await open("/verify-email?token=synthetic-token", passwordOnly);
  expect(buttons().some(button => button.textContent === "Try again")).toBe(true);
  expect(container.textContent).not.toMatch(/synthetic-token|private transport diagnostic/);
});

it("allows an invited person to retry Accept after a lost connection", async () => {
  network.mockResolvedValueOnce(Response.json({ user: { email } }))
    .mockResolvedValueOnce(Response.json({
      id: "inv_1", role: "member", organizationName: "Team", inviterEmail: "owner@example.test",
    }));
  await open(invite, passwordOnly);
  const accept = buttons().find(button => button.textContent === "Accept")!;
  network.mockRejectedValueOnce(new TypeError("private transport diagnostic"));
  await act(async () => accept.click());
  expect(accept.disabled).toBe(false);
  expect(container.textContent).toMatch(/try again/i);
  expect(container.textContent).not.toContain("private transport diagnostic");
});

it("keeps the wrong account visible and offers another attempt if sign-out fails", async () => {
  network.mockResolvedValueOnce(Response.json({ user: { email } }))
    .mockResolvedValueOnce(Response.json({ code: "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION" }, { status: 403 }));
  await open(invite, passwordOnly);
  const switchAccount = buttons().find(button => button.textContent === "Use another account")!;
  network.mockRejectedValueOnce(new TypeError("private transport diagnostic"));
  await act(async () => switchAccount.click());
  expect(switchAccount.disabled).toBe(false);
  expect(container.textContent).toContain(email);
  expect(container.textContent).toMatch(/try again/i);
  expect(container.textContent).not.toContain("private transport diagnostic");
});

it("allows verification resend without storage or a trusted return, but never turns it into a login", async () => {
  denyStorage();
  await open("/check-email?redirectTo=%2F%2Fforeign.test", { ...magicOnly, password: true });
  await typeEmail(email);
  await act(async () => buttons().find((button) => /request verification/i.test(button.textContent))!.click());
  expect(posts).toHaveLength(1);
  expect(posts[0]!.url.pathname + posts[0]!.url.search).toBe("/api/auth/send-verification-email");
  expect(posts[0]!.body).toEqual({ email, callbackURL: `${location.origin}/callback` });
  expect(container.querySelector('a[href^="/sign-in"]')?.getAttribute("href")).toBe("/sign-in");
  expect(location.href).not.toMatch(/ada|foreign/i);
});

it("consumes the one-page prefill without keeping the address in storage", async () => {
  sessionStorage.setItem(verificationKey, email);
  await open("/check-email", { ...magicOnly, password: true });
  expect(emailField().value).toBe(email);
  expect(sessionStorage.getItem(verificationKey)).toBeNull();
});

it.each(["?", "#"])("cleanResend: %semail wins over an older tab hint only on entry", async (separator) => {
  sessionStorage.setItem(verificationKey, "old@example.test");
  await open(`/check-email${separator}email=${encodeURIComponent(email)}`, passwordOnly);
  expect(location.pathname + location.search + location.hash).toBe("/check-email");
  expect(emailField().value).toBe(email);
  expect(sessionStorage.getItem(verificationKey)).toBeNull();
  await typeEmail(corrected);
  await submit();
  expect(posts.map(({ body }) => body)).toEqual([{ email: corrected, callbackURL: `${location.origin}/callback` }]);
  await follow("/sign-in");
  await vi.waitFor(() => expect(emailField().id).toBe("email"));
  expect(emailField().value).toBe("");
  await follow("/check-email");
  await vi.waitFor(() => expect(emailField().id).toBe("verification-email"));
  expect(emailField().value).toBe("");
});

describe.each(["sign-in", "sign-up"])("cleanResend from %s", (page) => {
  it.each(["available", "denied", "full"])("uses the corrected address and remains editable (storage: %s)", async (storage) => {
    sessionStorage.setItem(verificationKey, "old@example.test");
    if (storage === "denied") denyStorage();
    if (storage === "full") vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    await open(`/${page}?email=${encodeURIComponent(email)}`, passwordOnly);
    expect(emailField().value).toBe(email);
    await typeEmail(corrected);
    await submitPassword();
    await vi.waitFor(() => expect(location.pathname).toBe("/check-email"));
    await vi.waitFor(() => expect(emailField().id).toBe("verification-email"));
    expect(posts[0]!.url.pathname).toBe(`/api/auth/${page}/email`);
    expect(posts[0]!.body).toMatchObject({ email: corrected });
    expect(emailField().value).toBe(storage === "available" ? corrected : "");
    expect(location.href).not.toMatch(/ada|corrected|email=/);
    if (storage !== "available") await typeEmail(corrected);
    await submit();
    expect(posts[1]!.url.pathname).toBe("/api/auth/send-verification-email");
    expect(posts[1]!.body).toMatchObject({ email: corrected });
  });
});

it("uses the edited sign-in field when requesting verification without a password", async () => {
  await open(`/sign-in?email=${encodeURIComponent(email)}`, passwordOnly);
  await typeEmail(corrected);
  await follow("/check-email");
  await vi.waitFor(() => expect(emailField().id).toBe("verification-email"));
  expect(emailField().value).toBe(corrected);
  expect(location.href).not.toMatch(/ada|corrected|email=/);
  expect(posts).toEqual([]);
});

it.each([true, false])("cleanReset: forgot password reaches the confirmation (storage blocked: %s)", async (blocked) => {
  if (blocked) denyStorage();
  await open(`/forgot-password?redirectTo=${encodeURIComponent(join)}`, passwordOnly);
  await typeEmail(email);
  await submit();
  await vi.waitFor(() => expect(location.pathname).toBe("/reset-link-sent"));
  await vi.waitFor(() => expect(container.textContent).toContain("If an account uses"));
  expect(container.textContent.includes(email)).toBe(!blocked);
  expect(posts[0]!.url.pathname).toBe("/api/auth/request-password-reset");
  expect(posts[0]!.body).toEqual({
    email, redirectTo: `${location.origin}/reset-password?redirectTo=${encodeURIComponent(join)}`,
  });
  expect(location.href).not.toMatch(/ada|email=/);
  await follow("/sign-in");
  await vi.waitFor(() => expect(location.pathname).toBe("/sign-in"));
  expect(new URLSearchParams(location.search).get("redirectTo")).toBe(join);
});

it.each(["cancel", "success", "invalid", "missing"])("cleanReset: Back cannot restore reset credentials after %s", async (action) => {
  const router = await open("/forgot-password", passwordOnly);
  const credential = action === "missing" ? "error=INVALID_TOKEN" : "token=synthetic-token";
  await act(async () => {
    await router.navigate({ href: `/reset-password?${credential}&redirectTo=${encodeURIComponent(join)}` });
  });
  if (action === "cancel") {
    await follow("/sign-in");
  } else if (action !== "missing") {
    if (action === "invalid") responseStatus = 400;
    await submitPassword();
  }
  await vi.waitFor(() => expect(location.pathname).toBe("/sign-in"));
  await vi.waitFor(() => expect(container.querySelector('a[href^="/forgot-password"]')).not.toBeNull());
  expect([...new URLSearchParams(location.search)]).toEqual([["redirectTo", join]]);
  if (action === "cancel" || action === "missing") {
    expect(posts).toEqual([]);
  } else {
    expect(posts[0]!.url.pathname).toBe("/api/auth/reset-password");
    expect(posts[0]!.body).toEqual({ token: "synthetic-token", newPassword: password });
  }
  await act(async () => {
    window.history.back();
    await vi.waitFor(() => expect(location.pathname + location.search + location.hash).toBe("/forgot-password"));
  });
});

it("passwordless sign-up keeps the prefill in memory on its one redirect, not in the URL or links", async () => {
  await open(`/sign-up?${new URLSearchParams({ redirectTo: join, email })}`, magicOnly);
  await vi.waitFor(() => expect(location.pathname).toBe("/sign-in"));
  await vi.waitFor(() => expect(emailField().value).toBe(email));
  expect([...new URLSearchParams(location.search)]).toEqual([["redirectTo", join]]);
  for (const link of container.querySelectorAll("a")) expect(link.href).not.toContain("ada");
  expect(posts).toEqual([]);
});

it("does not offer reset when passwords are off, even on a direct recovery link", async () => {
  await open(`/reset-password?token=spent&redirectTo=${encodeURIComponent(join)}`, magicOnly);
  await vi.waitFor(() => expect(location.pathname).toBe("/sign-in"));
  expect([...new URLSearchParams(location.search)]).toEqual([["redirectTo", join]]);
  expect(container.querySelector('input[type="password"]')).toBeNull();
  expect(posts).toEqual([]);
});

it.each(["?", "#"])("does not reuse a %semail invitation hint for another invitation or on Back", async separator => {
  const router = await open(`${invite}${separator}email=${encodeURIComponent(email)}`, passwordOnly);
  expect(emailField().value).toBe(email);
  for (const href of ["/accept-invitation/inv_2", invite]) {
    await act(async () => { await router.navigate({ href }); });
    expect(emailField().value).toBe("");
    expect(emailField().readOnly).toBe(false);
    expect(location.href).not.toContain("ada");
  }
});

it("cleanResend: sign-up can request a link without registering, and reports a service failure", async () => {
  await open(`/sign-up?redirectTo=${encodeURIComponent(invite)}`, passwordOnly);
  await typeEmail(corrected);
  await follow("/check-email");
  await vi.waitFor(() => expect(emailField().id).toBe("verification-email"));
  expect(emailField().value).toBe(corrected);
  responseStatus = 503;
  await submit();
  expect(posts.map(({ body }) => body)).toEqual([{ email: corrected, callbackURL: location.origin + invite }]);
  expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/try again/i);
  expect(container.textContent).not.toContain("Unknown address");
});

it("cleanResend: an expired verification preserves the invitation, not the spent token", async () => {
  const callbackURL = location.origin + invite;
  network.mockResolvedValueOnce(Response.json({ code: "TOKEN_EXPIRED" }, { status: 401 }));
  await open(`/verify-email?${new URLSearchParams({ token: "spent", callbackURL })}`, passwordOnly);
  await follow("/sign-in");
  await vi.waitFor(() => expect(emailField().id).toBe("email"));
  expect(location.href).not.toContain("spent");
  await follow("/check-email");
  await vi.waitFor(() => expect(emailField().id).toBe("verification-email"));
  await typeEmail(corrected);
  await submit();
  expect(posts[0]!.body).toEqual({ email: corrected, callbackURL });
});

it.each(["session", "invitation"])("retries a temporary %s failure without treating the invitation as expired", async stage => {
  const session = () => Response.json({ user: { email } });
  if (stage === "invitation") network.mockResolvedValueOnce(session());
  network.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await open(invite, passwordOnly);
  expect(container.textContent).not.toMatch(/expired/i);
  network.mockResolvedValueOnce(session()).mockResolvedValueOnce(Response.json({
    id: "inv_1", role: "member", organizationName: "Team", inviterEmail: "owner@example.test",
  }));
  await act(async () => buttons().find(button => button.textContent === "Try again")!.click());
  await vi.waitFor(() => expect(buttons().some(button => button.textContent === "Accept")).toBe(true));
  expect(posts).toEqual([]);
});

it("keeps the sign-out page open for a retry until Core confirms", async () => {
  network.mockClear().mockRejectedValueOnce(new TypeError("private transport diagnostic"));
  await open("/sign-out", passwordOnly, true);
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/sign out/i));
  expect(location.pathname).toBe("/sign-out");
  const attempts = () => network.mock.calls.filter(([url]) =>
    new URL(url instanceof Request ? url.url : url, location.origin).pathname === "/api/auth/sign-out");
  expect(attempts()).toHaveLength(1);
  expect(container.textContent).not.toContain("private transport diagnostic");
  const retry = () => act(async () => buttons().find(button => button.textContent === "Try again")!.click());
  network.mockResolvedValueOnce(Response.json({ success: false }));
  await retry();
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/sign out/i));
  expect(location.pathname).toBe("/sign-out");
  expect(attempts()).toHaveLength(2);
  network.mockResolvedValueOnce(Response.json({ success: true }));
  await retry();
  await vi.waitFor(() => expect(location.pathname).toBe("/sign-in"));
  expect(attempts()).toHaveLength(3);
});
