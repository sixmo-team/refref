import { describe, expect, it } from "vitest";
import { callbackPath, callbackRedirectTo } from "@refref/types";
import { authAppHref, formReturn, safeRedirectTo, takeEmailHint, verifiedCallback } from "./redirect-to";

const app = "https://app.example.test";
const authApp = "https://auth.example.test";
const config = {
  appURL: app,
  trustedOrigins: [app, authApp, "http://other.test"],
};
const check = (value: string | undefined) =>
  safeRedirectTo(value, config, authApp);

describe("redirectTo check", () => {
  // The paths of the Console return-path tests, on a trusted origin.
  it.each([
    "/acme-demo/programs",
    "/acme-demo/referrers?page=2&q=a%20b",
    "/acme-demo/programs#rules",
    "/settings/account/profile",
    "/authors",
    "/",
  ])("accepts the path %s on a trusted origin", (path) => {
    expect(check(`${app}${path}`)).toBe(`${app}${path}`);
  });

  it("accepts every origin of the list except the auth app", () => {
    expect(check(`${app}/acme-demo`)).toBe(`${app}/acme-demo`);
    expect(check("http://other.test/programs")).toBe(
      "http://other.test/programs",
    );
  });

  // Each page of the auth app is an auth page: a return to sign-out would
  // end the new session.
  it.each(["/sign-out", "/sign-in", "/callback", "/accept-invitation/inv_1"])(
    "falls back to the webapp root for the auth app page %s",
    (path) => {
      expect(check(`${authApp}${path}`)).toBe(app);
    },
  );

  it("returns the normalized URL that it checked", () => {
    expect(check(`${app}/acme-demo/./x/../programs`)).toBe(
      `${app}/acme-demo/programs`,
    );
    expect(check("HTTPS://APP.EXAMPLE.TEST/acme-demo")).toBe(
      `${app}/acme-demo`,
    );
    expect(check(app)).toBe(`${app}/`);
  });

  // The rejected paths of the Console return-path tests, on a trusted origin.
  it.each([
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/\\/evil.example",
    "/acme-demo//programs",
    "/\t/evil.example",
    "/\n/evil.example",
    "/%2F/evil.example",
    "/%2f%2fevil.example",
    "/%5C/evil.example",
    "/auth",
    "/auth/sign-in",
    "/auth/sign-up?redirectTo=%2Fx",
    "/api/auth/sign-out",
    "/acme-demo/../auth/sign-in",
    "/%2e%2e/auth/sign-in",
    "/x?next=//evil.example",
  ])("falls back to the webapp root for the path %j", (path) => {
    expect(check(`${app}${path}`)).toBe(app);
  });

  it.each([
    undefined,
    "",
    // A relative path: the target must name its origin.
    "/acme-demo/programs",
    "acme-demo/programs",
    // Other origins, schemes, and ports.
    "https://evil.example/acme-demo/programs",
    "https://app.example.test.evil.example/",
    "http://app.example.test/acme-demo",
    "https://app.example.test:8443/acme-demo",
    "https://auth.example.test.evil.example/",
    // User information.
    "https://app.example.test@evil.example/",
    "https://evil.example%2F@app.example.test/",
    "https://user:secret@app.example.test/acme-demo",
    // Protocol-relative values.
    "//evil.example",
    "//app.example.test/acme-demo",
    "\\\\app.example.test/acme-demo",
    "/\\app.example.test/acme-demo",
    // Encoded values.
    "https%3A%2F%2Fapp.example.test%2Facme-demo",
    "https%253A%252F%252Fapp.example.test%252Facme-demo",
    "%2F%2Fevil.example",
    // Values that are not HTTP.
    "http:evil.example",
    "javascript:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html,x",
    "ftp://app.example.test/acme-demo",
    "blob:https://app.example.test/acme-demo",
    "mailto:someone@app.example.test",
    "file:///etc/passwd",
    // Control characters around a trusted URL.
    `\u0000${app}/acme-demo`,
    `${app}/acme-demo\n`,
  ])("falls back to the webapp root for %j", (value) => {
    expect(check(value)).toBe(app);
  });
});

describe("callback path", () => {
  const target = `${app}/acme-demo/referrers?page=2&q=a%20b&name=Zoë#rules`;

  it("carries redirectTo to the callback page", () => {
    const url = new URL(callbackPath(target), authApp);
    expect(url.pathname).toBe("/callback");
    expect(callbackRedirectTo(url.searchParams.get("redirectTo") ?? "")).toBe(
      target,
    );
    expect(callbackPath(undefined)).toBe("/callback");
  });

  // A plain URL is not base64url, and "_-_-_" has a length that no
  // base64url value has.
  it.each([undefined, "", `${app}/acme-demo`, "%2F%2F", "_-_-_"])(
    "falls back to the webapp root for the callback value %j",
    (value) => {
      expect(check(callbackRedirectTo(value))).toBe(app);
    },
  );
});

describe("email verification pages", () => {
  it("opens checked return and invitation pages after verification", () => {
    const page = callbackPath(`${app}/orders?one=1&two=2#detail`);
    expect(verifiedCallback("/accept-invitation/inv_abc?email=a%40b.test", authApp, config))
      .toBe(`${authApp}/accept-invitation/inv_abc`);
    for (const path of [page, "/accept-invitation/inv_abc"]) {
      expect(verifiedCallback(path, authApp, config)).toBe(`${authApp}${path}`);
      expect(verifiedCallback(`${authApp}${path}`, authApp, config)).toBe(`${authApp}${path}`);
    }
    expect(verifiedCallback(`${app}/next`, authApp, config)).toBe(`${app}/next`);
    for (const value of [undefined, "/", "//evil.test/callback", "/sign-out", `${authApp}/sign-out`,
      "not a url", "/callback?redirectTo=abc", callbackPath("https://evil.test")])
      expect(verifiedCallback(value, authApp, config)).toBeUndefined();
  });

  const href = (to: string, search = "") => authAppHref(to, search, config, authApp);
  it("never forwards reset credentials, hints, duplicates or unverified links", () => {
    const target = `${app}/work?tab=rules#orders`;
    const allowed = new URLSearchParams({ redirectTo: target });
    const current = `?token=secret&error=x&${allowed}&email=ada%40example.test`;
    expect(href("/sign-in", current)).toBe(`/sign-in?${allowed}`);
    expect(href("/callback", current)).toBe(callbackPath(target));
    expect(href("/forgot-password", current + "&redirectTo=y")).toBe("/forgot-password");
    expect(href("/check-email?redirectTo=https://evil.test", current)).toBe("/check-email");
    expect(href("/sign-up?email=a%40example.test", current)).toBe(`/sign-up?${allowed}`);
    expect(href("/reset-password?a=1", current)).toBe(`/reset-password?${allowed}`);
    expect(href("/sign-up")).toBe("/sign-up");
    expect(href("//evil.test/x")).toBe("/callback");
    expect(href(callbackPath("https://evil.test"))).toBe("/callback");
    expect(href(target)).toBe(callbackPath(target));
    expect(href("/callback", "?redirectTo=%2Faccept-invitation%2Finv_1")).toBe("/accept-invitation/inv_1");
  });

  it("preserves precisely the user-facing reauthentication notice and safe return on sign-in", () => {
    const next = `${app}/settings/profile?tab=email`;
    const marker = `?${new URLSearchParams({ redirectTo: next, reauthenticate: "true" })}`;
    const read = (searchStr: string, pathname = "/sign-in") =>
      formReturn({ pathname, searchStr, hash: "" }, config, authApp);
    expect(read(marker).replace).toBeUndefined();
    expect(read(`${marker}&token=hidden`).replace).toBe(`/sign-in${marker}`);
    expect(read("?reauthenticate=true&redirectTo=%2Fsettings%2Fprofile%3Ftab%3Demail").checked).toBe(next);
    expect(read("?reauthenticate=true&redirectTo=//foreign.test").checked).toBeUndefined();
    expect(read("?reauthenticate=true&reauthenticate=false").replace).toBe("/sign-in");
    expect(read("?reauthenticate=true", "/sign-up").replace).toBe("/sign-up");
    expect(read("?reauthenticate=1").replace).toBe("/sign-in");
  });
  it("normalizes form returns once without losing nested Console filters", () => {
    const next = `${app}/orders?tab=pending#view`;
    const clean = `?${new URLSearchParams({ redirectTo: next })}`;
    for (const pathname of ["/sign-in", "/sign-up", "/check-email"]) {
      const read = (searchStr: string, hash = "") => formReturn({ pathname, searchStr, hash }, config, authApp);
      expect(read(clean)).toEqual({ checked: next, redirectTo: next, replace: undefined });
      expect(read(clean, "token=secret").replace).toBe(pathname + clean);
      expect(read(clean + "&email=a%40b.test").replace).toBe(pathname + clean);
      for (const bad of ["?redirectTo=", "?token=secret", "?redirectTo=//other.test", clean + "&redirectTo=duplicate"])
        expect(read(bad)).toEqual({ checked: undefined, redirectTo: undefined, replace: pathname });
    }
  });
  it("consumes old query and new fragment hints once, bound to the invitation", () => {
    for (const hint of ["?email=ada%40example.test", "#email=ada%40example.test"]) {
      const path = "/accept-invitation/inv_1";
      const current = new URL(authApp + path + hint);
      const state = { key: "k" };
      const history = { state, replaceState: (kept: object, _title: string, url?: URL | string | null) => {
        expect(kept).toBe(state);
        current.href = String(url);
      } };
      const take = () => takeEmailHint(current, history);
      expect(take()).toEqual({ invitationHint: { path, email: "ada@example.test" } });
      expect(current.href).toBe(authApp + path);
      expect(take()).toEqual({});
    }
  });
});

it("keeps checked program, merchant and explicit invitation returns separate from form credentials", () => {
  const program = `${app}/participant-portal/join/program-123`;
  const invite = "/accept-invitation/invite_123";
  const entry = `?${new URLSearchParams({ redirectTo: program })}`;
  const explicit = `/sign-in?redirectTo=${encodeURIComponent(invite)}`;
  for (const search of ["", entry]) {
    expect(authAppHref(`${explicit}&token=spent`, search, config, authApp)).toBe(explicit);
    expect(authAppHref("/callback", new URL(explicit, authApp).search, config, authApp)).toBe(invite);
  }
  expect(authAppHref("/check-email?email=ada%40example.test", entry, config, authApp)).toBe(`/check-email${entry}`);
  expect(authAppHref("/sign-in?token=spent", entry, config, authApp)).toBe(`/sign-in${entry}`);
  expect(authAppHref(`${app}/dashboard`, entry, config, authApp)).toBe(callbackPath(`${app}/dashboard`));
  expect(authAppHref(`${app}/`, entry, config, authApp)).toBe(callbackPath(`${app}/`));
  expect(verifiedCallback(program, authApp, config)).toBe(program);
  expect(verifiedCallback(`${app}/callback`, authApp, config)).toBeUndefined();
});

it.each([
  "https://foreign.example/", "//foreign.example", "/\\foreign.example", "/%2f%2fforeign.example",
  "/participant-portal/join/p?email=private", "/participant-portal/join/p#private",
  "/participant-portal/join/p/../other", "/participant-portal/join/p%2fother", `${app}/dashboard\u0085`,
])("drops %j before navigation and rejects the same callback on the server", value => {
  for (const target of value.startsWith("/") ? [value, app + value] : [value]) {
    const search = `?${new URLSearchParams({ redirectTo: target })}`;
    expect(authAppHref("/sign-in", search, config, authApp)).toBe("/sign-in");
    expect(verifiedCallback(target, authApp, config)).toBeUndefined();
  }
});

it("preserves the program and strips unrecognized hints without recent URL APIs", () => {
  const size = Object.getOwnPropertyDescriptor(URLSearchParams.prototype, "size")!;
  const parse = Object.getOwnPropertyDescriptor(URL, "parse")!;
  const canParse = Object.getOwnPropertyDescriptor(URL, "canParse")!;
  try {
    Reflect.deleteProperty(URLSearchParams.prototype, "size");
    Reflect.deleteProperty(URL, "parse");
    Reflect.deleteProperty(URL, "canParse");
    const program = `${app}/participant-portal/join/program-123`;
    const search = `?${new URLSearchParams({ redirectTo: program })}`;
    const callback = callbackPath(program);
    expect(authAppHref("/callback", search, config, authApp)).toBe(callback);
    expect(verifiedCallback(callback, authApp, config)).toBe(authApp + callback);
    expect(verifiedCallback(callback + "&redirectTo=other", authApp, config)).toBeUndefined();
    expect(verifiedCallback("/accept-invitation/id?email=partner%40example.org", authApp, config))
      .toBe(authApp + "/accept-invitation/id");
    const form = (searchStr: string) => formReturn({ pathname: "/sign-in", searchStr, hash: "" }, config, authApp);
    expect(form(search)).toMatchObject({ checked: program, replace: undefined });
    expect(form(search + "&email=hint")).toMatchObject({ replace: `/sign-in${search}` });
    expect(form(search + "&redirectTo=second")).toMatchObject({ replace: "/sign-in" });
  } finally {
    Object.defineProperty(URLSearchParams.prototype, "size", size);
    Object.defineProperty(URL, "parse", parse);
    Object.defineProperty(URL, "canParse", canParse);
  }
});
