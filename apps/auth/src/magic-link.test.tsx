// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createBrowserHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import type { AuthAppConfig } from "@refref/types";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { routeTree } from "./routeTree.gen";
import { takeEmailHint } from "./lib/redirect-to";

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
    return Response.json(responseStatus === 200 ? { status: true } : {
      code: "USER_NOT_FOUND", message: `Unknown address: ${email}`,
    }, { status: responseStatus });
  });
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  closeHistory();
  posts.length = 0;
  responseStatus = 200;
  sessionStorage.clear();
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function open(path: string, signInMethods: AuthAppConfig["signInMethods"]) {
  window.history.replaceState(null, "", path);
  const hints = takeEmailHint(window.location, window.history);
  const history = createBrowserHistory();
  closeHistory = () => history.destroy();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const router = createRouter({
    history, routeTree,
    context: { config: { appURL: app, trustedOrigins: [app], signInMethods }, ...hints },
  });
  await router.load();
  await act(async () => root.render(<RouterProvider router={router} />));
}

const buttons = () => [...container.querySelectorAll("button")];
const magic = () => buttons().find((button) => /email me a sign-in link/i.test(button.textContent));
const emailField = () => container.querySelector<HTMLInputElement>('input[type="email"]')!;

async function typeEmail(address: string) {
  const input = emailField();
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, address);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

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

it("allows verification resend without storage or a trusted return, but never turns it into a login", async () => {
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
  sessionStorage.setItem("better-auth-ui.verify-email", email);
  await open("/check-email", { ...magicOnly, password: true });
  expect(emailField().value).toBe(email);
  expect(sessionStorage.getItem("better-auth-ui.verify-email")).toBeNull();
});
