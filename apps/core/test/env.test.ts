import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEnv } from "../src/env.js";

const databaseUrl = "postgresql://refref:db-password@localhost:5432/refref";
const dir = mkdtempSync(join(tmpdir(), "core-env-"));
const mail = { REFREF_MAIL_FILE: join(dir, "mail.json") };
beforeAll(() => {
  writeFileSync(mail.REFREF_MAIL_FILE, JSON.stringify({
    settings: {
      REFREF_MAIL_TRANSPORT: "smtp", REFREF_SMTP_FROM: "sender@example.test",
      REFREF_SMTP_HOST: "smtp.refref.test", REFREF_SMTP_PORT: "465", REFREF_SMTP_TLS: "implicit",
    },
    destination: { transport: "smtp", host: "smtp.refref.test", port: 465, address: "192.0.2.7", tls: "implicit" },
  }), { mode: 0o400 });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const production = {
  NODE_ENV: "production",
  DATABASE_URL: databaseUrl,
  APP_URL: "https://console.example.test",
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

describe("core environment", () => {
  it("rejects a partial invitation or insecure production destination", () => {
    const project = { ...production, ...mail, CONSOLE_INVITE_PROJECT_ID: "operator-live" };
    expect(parseError(project)).toContain("CONSOLE_INVITE_PROGRAM_ID");
    const both = { ...project, CONSOLE_INVITE_PROGRAM_ID: "classic" };
    expect(parseError(both)).toContain("PARTNER_ORIGIN");
    expect(parseError({ ...both, PARTNER_ORIGIN: "http://operator.test" })).toContain("PARTNER_ORIGIN");
    expect(parseEnv({ ...both, PARTNER_ORIGIN: "https://operator.test" }).PARTNER_ORIGIN).toBe("https://operator.test");
  });
  it("methodMatrix: accepts magic-only but not an empty or invalid selection", () => {
    const env = { ...mail, DATABASE_URL: databaseUrl, ENABLE_PASSWORD_AUTH: "false" };
    expect(parseEnv({ ...env, ENABLE_MAGIC_LINK_AUTH: "true" })).toMatchObject({
      ENABLE_PASSWORD_AUTH: false, ENABLE_MAGIC_LINK_AUTH: true, ENABLED_SOCIAL_AUTH: [],
    });
    expect(() => parseEnv(env)).toThrow("ENABLE_PASSWORD_AUTH");
    expect(() => parseEnv({ ...env, ENABLE_MAGIC_LINK_AUTH: "1" })).toThrow("ENABLE_MAGIC_LINK_AUTH");
    expect(() => parseEnv({ ...env, ENABLED_SOCIAL_AUTH: "google", GOOGLE_CLIENT_ID: "  ", GOOGLE_CLIENT_SECRET: "unused" }))
      .toThrow("GOOGLE_CLIENT_ID");
  });
  it("parses the two independent Workspace limits and rejects non-positive or fractional limits", () => {
    const env = { ...production, ...mail, REFREF_TEAM_MEMBER_LIMIT: "3", REFREF_PENDING_INVITE_LIMIT: "7" };
    expect(parseEnv(env)).toMatchObject({ REFREF_TEAM_MEMBER_LIMIT: 3, REFREF_PENDING_INVITE_LIMIT: 7 });
    for (const name of ["REFREF_TEAM_MEMBER_LIMIT", "REFREF_PENDING_INVITE_LIMIT"])
      for (const value of ["0", "-1", "1.5", "9007199254740992"])
        expect(parseError({ ...env, [name]: value })).toContain(name);
  });
  it("applies the local defaults outside production", () => {
    expect(parseEnv({ ...mail, DATABASE_URL: databaseUrl, PORT: "" })).toEqual({
      mail: {
        transport: "smtp", host: "smtp.refref.test", port: 465,
        address: "192.0.2.7", tls: "implicit", from: "sender@example.test",
      },
      NODE_ENV: "development",
      PORT: 3004,
      HOST: "0.0.0.0",
      LOG_LEVEL: "info",
      DATABASE_URL: databaseUrl,
      APP_URL: "http://localhost:3000",
      REFERRAL_WORKER_ENABLED: true,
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
        ...mail,
        DATABASE_URL: databaseUrl,
        WEBHOOK_ALLOW_PRIVATE_TARGETS: "true",
      }),
    ).toMatchObject({ webhookTransport: { allowPrivateTargets: true } });
  });

  it("accepts a complete production environment", () => {
    expect(
      parseEnv({ ...production, ...mail, PORT: "8080", LOG_LEVEL: "warn" }),
    ).toMatchObject({
      ...production,
      PORT: 8080,
      LOG_LEVEL: "warn",
    });
    expect(
      parseEnv({
        ...production,
        ...mail,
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
      expect(parseEnv({ ...mail, DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });

  it("requires a private descriptor and rejects ambient provider secrets and production capture", () => {
    for (const extra of [{}, { ...mail, REFREF_POSTBOX_SECRET_ACCESS_KEY: "do-not-log" },
      { REFREF_MAIL_TRANSPORT: "capture" }]) {
      expect(parseError({ ...production, ...extra })).toBe("Invalid or unauthorized mail configuration");
    }
  });

  it("names each missing variable", () => {
    expect(parseError({})).toBe(
      "Invalid core environment:\n- DATABASE_URL is missing",
    );
  });

  it("has no localhost fallback or default secret in production", () => {
    expect(
      parseError({ NODE_ENV: "production", DATABASE_URL: databaseUrl }),
    ).toBe(
      [
        "Invalid core environment for production:",
        "- CORE_URL is missing",
        "- APP_URL is missing",
        "- AUTH_APP_URL is missing",
        "- BETTER_AUTH_SECRET is missing",
      ].join("\n"),
    );
  });

  it("requires HTTPS origins in production", () => {
    expect(
      parseError({
        ...production,
        CORE_URL: "http://core.example.test",
        TRUSTED_ORIGINS:
          "https://console.example.test,http://docs.example.test",
      }),
    ).toBe(
      [
        "Invalid core environment for production:",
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
        "Invalid core environment:",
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
      REFERRAL_WORKER_ENABLED: "yes",
      PORT: "http",
      LOG_LEVEL: "loud",
      AUTH_COOKIE_SAME_SITE: "strict",
      TRUST_PROXY: "maybe",
      ENABLED_SOCIAL_AUTH: "github",
    });
    expect(message.split("\n")).toEqual([
      "Invalid core environment for production:",
      "- PORT is invalid: Invalid input: expected number, received NaN",
      expect.stringMatching(/^- LOG_LEVEL is invalid: Invalid option/),
      "- DATABASE_URL is invalid: Expected a postgres:// or postgresql:// URL",
      '- REFERRAL_WORKER_ENABLED is invalid: Invalid option: expected one of "true"|"false"',
      '- TRUST_PROXY is invalid: Invalid option: expected one of "true"|"false"',
      "- APP_URL is invalid: Expected an origin, such as https://app.example.com, with no path or trailing slash",
      '- AUTH_COOKIE_SAME_SITE is invalid: Invalid option: expected one of "lax"|"none"',
      '- ENABLED_SOCIAL_AUTH is invalid: Invalid input: expected "google"',
    ]);
    expect(message).not.toContain("github");
    expect(message).not.toContain("db-password");
    expect(message).not.toContain("auth-secret-value");
  });
});
