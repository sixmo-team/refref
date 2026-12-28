import { describe, expect, it } from "vitest";
import { webappConfigFromEnv } from "./env";
import { projectWebsite } from "./project-onboarding";

describe("build-time configuration", () => {
  it("uses only operator-selected navigation addresses, not automatic vendor fallbacks", () => {
    const origin = "https://docs.example.test";
    expect(webappConfigFromEnv({ VITE_DOCS_ORIGIN: origin, VITE_COMMUNITY_URL: origin + "/community" }))
      .toMatchObject({ docsOrigin: origin, communityURL: origin + "/community" });
    expect(webappConfigFromEnv({}).docsOrigin).toBeUndefined();
    expect(webappConfigFromEnv({}).communityURL).toBeUndefined();
    expect(() => webappConfigFromEnv({ VITE_DOCS_ORIGIN: origin + "/guide" })).toThrow("VITE_DOCS_ORIGIN");
    for (const value of ["http://outside.test", "//unexpected.test", "https://name@docs.test", origin + "?t=key", origin + "#private"])
      for (const name of ["VITE_DOCS_ORIGIN", "VITE_COMMUNITY_URL"])
        expect(() => webappConfigFromEnv({ [name]: value })).toThrow(name);
  });
  it("keeps password sign-in on closed installations and refuses an unusable method set", () => {
    expect(webappConfigFromEnv({ VITE_DISABLE_SIGN_UP: "true" }).signInMethods).toEqual({
      password: true, signUp: false, google: false, magicLink: false,
    });
    expect(webappConfigFromEnv({ VITE_ENABLE_PASSWORD_AUTH: "false", VITE_ENABLE_MAGIC_LINK_AUTH: "true" }).signInMethods)
      .toEqual({ password: false, magicLink: true, google: false, signUp: true });
    expect(webappConfigFromEnv({ VITE_ENABLE_MAGIC_LINK_AUTH: "true", VITE_ENABLED_SOCIAL_AUTH: "google" }).signInMethods)
      .toEqual({ password: true, magicLink: true, google: true, signUp: true });
    expect(() => webappConfigFromEnv({ VITE_ENABLE_MAGIC_LINK_AUTH: "yes" })).toThrow("VITE_ENABLE_MAGIC_LINK_AUTH");
    expect(() => webappConfigFromEnv({ VITE_ENABLE_PASSWORD_AUTH: "false" })).toThrow("sign-in method");
    expect(() => webappConfigFromEnv({ VITE_ENABLED_SOCIAL_AUTH: "unknown" })).toThrow("VITE_ENABLED_SOCIAL_AUTH");
  });
  it("consoleInvite: only the explicit public switch enables installation referrals", () => {
    expect(webappConfigFromEnv({ VITE_CONSOLE_INVITE_ENABLED: "true" }).consoleInviteEnabled).toBe(true);
    for (const value of ["", "false"])
      expect(webappConfigFromEnv({ VITE_CONSOLE_INVITE_ENABLED: value }).consoleInviteEnabled).toBe(false);
    expect(() => webappConfigFromEnv({ VITE_CONSOLE_INVITE_ENABLED: "1" })).toThrow("VITE_CONSOLE_INVITE_ENABLED");
  });
  it("uses the local services without build variables", () => {
    expect(webappConfigFromEnv({})).toEqual({
      coreURL: "http://localhost:3004",
      apiURL: "http://localhost:3001",
      authAppURL: "http://localhost:3006",
      referURL: "http://localhost:3002",
      assetsURL: "http://localhost:3005",
      partnerOrigin: "http://localhost:4310",
      consoleInviteEnabled: false,
      signInMethods: { password: true, signUp: true, google: false, magicLink: false },
    });
  });

  it("reads an empty value as unset", () => {
    expect(
      webappConfigFromEnv({
        VITE_CORE_URL: "",
        VITE_API_URL: "",
        VITE_AUTH_APP_URL: "",
        VITE_REFER_URL: "",
        VITE_ASSETS_URL: "",
        VITE_ENABLE_PASSWORD_AUTH: "",
      }),
    ).toEqual(webappConfigFromEnv({}));
  });

  it("reads the service URLs and the sign-in methods", () => {
    expect(
      webappConfigFromEnv({
        VITE_CORE_URL: "https://core.example.test",
        VITE_API_URL: "https://api.example.test",
        VITE_AUTH_APP_URL: "https://auth.example.test",
        VITE_REFER_URL: "https://refer.example.test",
        VITE_ASSETS_URL: "http://127.0.0.1:3005",
        VITE_PARTNER_ORIGIN: "https://partner.example.test",
        VITE_ENABLE_PASSWORD_AUTH: "false",
        VITE_ENABLED_SOCIAL_AUTH: "google",
        VITE_DISABLE_SIGN_UP: "true",
      }),
    ).toMatchObject({
      coreURL: "https://core.example.test",
      apiURL: "https://api.example.test",
      authAppURL: "https://auth.example.test",
      referURL: "https://refer.example.test",
      assetsURL: "http://127.0.0.1:3005",
      partnerOrigin: "https://partner.example.test",
      signInMethods: { password: false, signUp: false, google: true, magicLink: false },
    });
  });

  it("refuses a flag that is not true or false", () => {
    expect(() =>
      webappConfigFromEnv({ VITE_ENABLE_PASSWORD_AUTH: "yes" }),
    ).toThrow("VITE_ENABLE_PASSWORD_AUTH must be true or false");
  });

  it.each([
    "core",
    "https://core.example.test/",
    "https://core.example.test/api",
    "ftp://core.example.test",
  ])("refuses %s, which is not an HTTP(S) origin", (value) => {
    for (const name of [
      "VITE_CORE_URL",
      "VITE_API_URL",
      "VITE_AUTH_APP_URL",
      "VITE_REFER_URL",
      "VITE_ASSETS_URL",
      "VITE_PARTNER_ORIGIN",
    ] as const)
      expect(() => webappConfigFromEnv({ [name]: value })).toThrow(
        `${name} must be an HTTP(S) origin`,
      );
  });
});

it("opens the configured Console and validates project websites on a constructor-only URL runtime", () => {
  const parse = Object.getOwnPropertyDescriptor(URL, "parse")!;
  const canParse = Object.getOwnPropertyDescriptor(URL, "canParse")!;
  try {
    Reflect.deleteProperty(URL, "parse");
    Reflect.deleteProperty(URL, "canParse");
    const origin = "https://docs.example.test";
    expect(webappConfigFromEnv({ VITE_DOCS_ORIGIN: origin }).docsOrigin).toBe(origin);
    expect(projectWebsite("shop.example.test/p")).toBe("https://shop.example.test/p");
    expect(projectWebsite("https://shop.example.test:99999")).toBeNull();
    expect(projectWebsite("https://name@shop.example.test")).toBeNull();
    expect(() => webappConfigFromEnv({ VITE_CORE_URL: "https://bad host" })).toThrow("VITE_CORE_URL");
  } finally {
    Object.defineProperty(URL, "parse", parse);
    Object.defineProperty(URL, "canParse", canParse);
  }
});
