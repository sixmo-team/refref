import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/env.js";

const databaseUrl = "postgresql://refref:db-password@localhost:5432/refref";
const production = {
  NODE_ENV: "production",
  DATABASE_URL: databaseUrl,
  APP_URL: "https://console.example.test",
  REFERRAL_HOST_URL: "https://refer.example.test",
  CORE_URL: "https://core.example.test",
  AUTH_APP_URL: "https://auth.example.test",
  BETTER_AUTH_SECRET: "auth-secret-value",
};

function parseError(source: NodeJS.ProcessEnv) {
  try {
    parseEnv(source);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("parseEnv accepted an invalid environment");
}

describe("API environment", () => {
  it("methodMatrix: accepts magic-only but not an empty or invalid selection", () => {
    const env = { DATABASE_URL: databaseUrl, ENABLE_PASSWORD_AUTH: "false" };
    expect(parseEnv({ ...env, ENABLE_MAGIC_LINK_AUTH: "true" })).toMatchObject({
      ENABLE_PASSWORD_AUTH: false, ENABLE_MAGIC_LINK_AUTH: true, ENABLED_SOCIAL_AUTH: [],
    });
    expect(() => parseEnv(env)).toThrow("ENABLE_PASSWORD_AUTH");
    expect(() => parseEnv({ ...env, ENABLE_MAGIC_LINK_AUTH: "1" })).toThrow("ENABLE_MAGIC_LINK_AUTH");
    expect(() => parseEnv({ ...env, ENABLED_SOCIAL_AUTH: "google", GOOGLE_CLIENT_ID: "  ", GOOGLE_CLIENT_SECRET: "unused" }))
      .toThrow("GOOGLE_CLIENT_ID");
  });
  it("rejects incomplete or overlapping classic origins", () => {
    const env = { ...production, PARTNER_ORIGIN: "https://partner.test",
      CLASSIC_API_ORIGIN: "https://classic-api.test", CLASSIC_REFER_ORIGIN: "https://classic-refer.test" };
    expect(parseEnv(env).CLASSIC_REFER_ORIGIN).toBe(env.CLASSIC_REFER_ORIGIN);
    for (const value of ["", env.CLASSIC_API_ORIGIN, env.PARTNER_ORIGIN, "https://classic.test/r", "http://classic.test"])
      expect(() => parseEnv({ ...env, CLASSIC_REFER_ORIGIN: value })).toThrow();
  });
  it("parses the two independent Workspace limits and rejects non-positive or fractional limits", () => {
    const env = { ...production, REFREF_TEAM_MEMBER_LIMIT: "3", REFREF_PENDING_INVITE_LIMIT: "7" };
    expect(parseEnv(env)).toMatchObject({ REFREF_TEAM_MEMBER_LIMIT: 3, REFREF_PENDING_INVITE_LIMIT: 7 });
    for (const name of ["REFREF_TEAM_MEMBER_LIMIT", "REFREF_PENDING_INVITE_LIMIT"])
      for (const value of ["0", "-1", "1.5", "9007199254740992"])
        expect(parseError({ ...env, [name]: value })).toContain(name);
  });
  it("applies the local defaults outside production", () => {
    expect(parseEnv({ DATABASE_URL: databaseUrl, PORT: "" })).toEqual({
      NODE_ENV: "development",
      PORT: 3001,
      HOST: "0.0.0.0",
      LOG_LEVEL: "info",
      DATABASE_URL: databaseUrl,
      APP_URL: "http://localhost:3000",
      REFERRAL_HOST_URL: "http://localhost:3002",
      TRUST_PROXY: false,
      webhookTransport: { allowedOrigins: new Set(), allowPrivateTargets: false },
      CORE_URL: "http://localhost:3004",
      AUTH_APP_URL: "http://localhost:3006",
      TRUSTED_ORIGINS: ["http://localhost:3000", "http://localhost:3006"],
      AUTH_COOKIE_SAME_SITE: "lax",
      ENABLE_PASSWORD_AUTH: true,
      ENABLE_MAGIC_LINK_AUTH: false,
      DISABLE_SIGN_UP: false,
      REFREF_TEAM_MEMBER_LIMIT: 100,
      REFREF_PENDING_INVITE_LIMIT: 100,
      ENABLED_SOCIAL_AUTH: [],
    });
  });

  // Local HTTP delivery and production destinations follow different policies.
  it("refuses webhooks to private addresses in production", () => {
    expect(() =>
      parseEnv({ ...production, WEBHOOK_ALLOW_PRIVATE_TARGETS: "true" }),
    ).toThrow(
      "- WEBHOOK_ALLOW_PRIVATE_TARGETS is invalid: Production refuses webhooks to private addresses",
    );
    expect(
      parseEnv({
        DATABASE_URL: databaseUrl,
        WEBHOOK_ALLOW_PRIVATE_TARGETS: "true",
      }),
    ).toMatchObject({ webhookTransport: { allowPrivateTargets: true } });
  });

  it("accepts a complete production environment", () => {
    expect(
      parseEnv({ ...production, PORT: "8080", LOG_LEVEL: "warn" }),
    ).toMatchObject({
      ...production,
      PORT: 8080,
      LOG_LEVEL: "warn",
    });
    expect(
      parseEnv({
        ...production,
        TRUSTED_ORIGINS:
          " https://console.example.test, https://docs.example.test ,",
        AUTH_COOKIE_SAME_SITE: "none",
        ENABLE_PASSWORD_AUTH: "false",
        DISABLE_SIGN_UP: "true",
        ENABLED_SOCIAL_AUTH: "google",
        GOOGLE_CLIENT_ID: "google-id",
        GOOGLE_CLIENT_SECRET: "google-secret",
      }),
    ).toMatchObject({
      TRUSTED_ORIGINS: [
        "https://console.example.test",
        "https://docs.example.test",
      ],
      AUTH_COOKIE_SAME_SITE: "none",
      ENABLE_PASSWORD_AUTH: false,
      ENABLE_MAGIC_LINK_AUTH: false,
      DISABLE_SIGN_UP: true,
      ENABLED_SOCIAL_AUTH: ["google"],
    });
  });

  it("accepts a Unix-socket or multi-host DATABASE_URL", () => {
    for (const url of [
      "postgresql://refref@/refref?host=/var/run/postgresql",
      "postgres://refref@db-1:5432,db-2:5432/refref",
    ])
      expect(parseEnv({ DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });

  it("names each missing variable", () => {
    expect(parseError({})).toBe(
      "Invalid API environment:\n- DATABASE_URL is missing",
    );
  });

  it("has no localhost fallback or default secret in production", () => {
    expect(
      parseError({ NODE_ENV: "production", DATABASE_URL: databaseUrl }),
    ).toBe(
      [
        "Invalid API environment for production:",
        "- REFERRAL_HOST_URL is missing",
        "- CORE_URL is missing",
        "- APP_URL is missing",
        "- AUTH_APP_URL is missing",
        "- BETTER_AUTH_SECRET is missing",
      ].join("\n"),
    );
  });

  it("requires HTTPS origins in production, as core does", () => {
    expect(
      parseError({
        ...production,
        CORE_URL: "http://core.example.test",
        TRUSTED_ORIGINS:
          "https://console.example.test,http://docs.example.test",
      }),
    ).toBe(
      [
        "Invalid API environment for production:",
        "- CORE_URL is invalid: Expected an https:// origin in production",
        "- TRUSTED_ORIGINS is invalid: Expected an https:// origin in production",
      ].join("\n"),
    );
  });

  it("requires the Google credentials when Google sign-in is on", () => {
    expect(
      parseError({ DATABASE_URL: databaseUrl, ENABLED_SOCIAL_AUTH: "google" }),
    ).toBe(
      [
        "Invalid API environment:",
        "- GOOGLE_CLIENT_ID is missing",
        "- GOOGLE_CLIENT_SECRET is missing",
      ].join("\n"),
    );
  });

  it("names each invalid variable and shows no value", () => {
    const message = parseError({
      ...production,
      DATABASE_URL: "mysql://refref:db-password@localhost/refref",
      APP_URL: "https://console.example.test/console",
      REFERRAL_HOST_URL: "ftp://refer.example.test",
      PORT: "http",
      LOG_LEVEL: "loud",
      AUTH_COOKIE_SAME_SITE: "strict",
      TRUST_PROXY: "maybe",
      ENABLED_SOCIAL_AUTH: "github",
    });
    expect(message.split("\n")).toEqual([
      "Invalid API environment for production:",
      "- PORT is invalid: Invalid input: expected number, received NaN",
      expect.stringMatching(/^- LOG_LEVEL is invalid: Invalid option/),
      "- DATABASE_URL is invalid: Expected a postgres:// or postgresql:// URL",
      "- REFERRAL_HOST_URL is invalid: Invalid URL",
      '- TRUST_PROXY is invalid: Invalid option: expected one of "true"|"false"',
      "- APP_URL is invalid: Expected an origin, such as https://app.example.com, with no path or trailing slash",
      '- AUTH_COOKIE_SAME_SITE is invalid: Invalid option: expected one of "lax"|"none"',
      '- ENABLED_SOCIAL_AUTH is invalid: Invalid input: expected "google"',
    ]);
    expect(message).not.toContain("github");
    expect(message).not.toContain("db-password");
    expect(message).not.toContain("auth-secret-value");
  });

  it("deduplicates equivalent origins and rejects the whole list for an invalid endpoint", () => {
    const env = { ...production, WEBHOOK_ALLOWED_ORIGINS: "https://ONE.test:443/, https://one.test,https://two.test:443" };
    expect(parseEnv(env).webhookTransport.allowedOrigins).toEqual(new Set(["https://one.test", "https://two.test"]));
    expect(() => parseEnv({ ...env, WEBHOOK_ALLOWED_ORIGINS: "https://valid.test,https://invalid.test/path" }))
      .toThrow(/WEBHOOK_ALLOWED_ORIGINS is invalid: Invalid WEBHOOK_ALLOWED_ORIGINS$/);
  });

  it("reports all invalid settings even when a destination is malformed", () => {
    const message = parseError({ PORT: "bad", WEBHOOK_ALLOWED_ORIGINS: "https://private-value.test/path" });
    expect(message).toContain("- PORT is invalid:");
    expect(message).toContain("- DATABASE_URL is missing");
    expect(message).toContain("- WEBHOOK_ALLOWED_ORIGINS is invalid:");
    expect(message).not.toContain("private-value");
  });
});
