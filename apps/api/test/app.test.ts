import { expect, it, vi } from "vitest";
import { createDb } from "@refref/coredb";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { silentProductionEnv } from "./utils/env.js";

// The real getAuth, with its calls recorded.
const { getAuth } = vi.hoisted(() => ({ getAuth: vi.fn() }));
vi.mock("@refref/auth", async (importOriginal) => {
  const auth = await importOriginal<typeof import("@refref/auth")>();
  getAuth.mockImplementation(auth.getAuth);
  return { ...auth, getAuth };
});

it("starts no referral worker", async () => {
  const app = await buildApp({ env: silentProductionEnv });
  // A worker pass starts with Project discovery.
  const findProjects = vi.spyOn(app.db.query.project, "findMany");
  await app.ready();
  await app.close();
  expect(findProjects).not.toHaveBeenCalled();
});

it("builds the Better Auth configuration of core", async () => {
  getAuth.mockClear();
  const env = parseEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: "postgresql://mock:mock@localhost:5432/mock",
    APP_URL: "https://app.example.test",
    CORE_URL: "https://core.example.test",
    AUTH_APP_URL: "https://auth.example.test",
    AUTH_COOKIE_SAME_SITE: "none",
    ENABLED_SOCIAL_AUTH: "google",
    GOOGLE_CLIENT_ID: "google-id",
    GOOGLE_CLIENT_SECRET: "google-secret",
    REFREF_MAIL_FILE: "/not-mounted/mail.json",
    REFREF_RESEND_API_KEY: "do-not-read",
  });
  const app = await buildApp({ env });
  await app.close();
  expect(getAuth).toHaveBeenCalledOnce();
  expect(env).not.toHaveProperty("REFREF_MAIL_FILE");
  expect(env).not.toHaveProperty("REFREF_RESEND_API_KEY");
  await expect(getAuth.mock.calls[0]?.[0].sendEmail("verification", {
    to: "user@example.test", subject: "private", html: "private", link: "token=private",
  })).rejects.toEqual(new Error("API does not send email"));
  expect(getAuth.mock.calls[0]?.[0]).toMatchObject({
    baseURL: "https://core.example.test",
    linkBaseURL: "https://auth.example.test",
    trustedOrigins: ["https://app.example.test", "https://auth.example.test"],
    alwaysCheckOrigin: true,
    cookieSameSite: "none",
    enablePasswordAuth: true,
    enabledSocialAuth: ["google"],
    google: { clientId: "google-id", clientSecret: "google-secret" },
  });
});

it.each([
  { trustProxy: undefined, ip: "169.254.1.1" },
  { trustProxy: "true", ip: "198.51.100.9" },
])(
  "TRUST_PROXY=$trustProxy: the client IP is $ip",
  async ({ trustProxy, ip }) => {
    const app = await buildApp({
      env: parseEnv({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://mock:mock@localhost:5432/mock",
        TRUST_PROXY: trustProxy,
      }),
    });
    app.get("/ip-probe", async (request) => ({ ip: request.ip }));
    const response = await app.inject({
      method: "GET",
      url: "/ip-probe",
      remoteAddress: "169.254.1.1",
      headers: { "x-forwarded-for": "198.51.100.9" },
    });
    expect(response.json()).toEqual({ ip });
    await app.close();
  },
);

it("mounts no Better Auth handler", async () => {
  const app = await buildApp({ env: silentProductionEnv });
  for (const [method, url] of [
    ["GET", "/api/auth/get-session"],
    ["POST", "/api/auth/sign-in/email"],
    ["POST", "/api/auth/request-password-reset"],
    ["POST", "/api/auth/send-verification-email"],
  ] as const) {
    const response = await app.inject({
      method,
      url,
      headers: { origin: silentProductionEnv.APP_URL },
      payload:
        method === "POST"
          ? { email: "user@example.test", password: "password-value" }
          : undefined,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  }
  await app.close();
});

it("registers no /apps/v1 route", async () => {
  const app = await buildApp({ env: silentProductionEnv });
  const response = await app.inject({
    method: "GET",
    url: "/apps/v1/projects",
  });
  expect(response.statusCode).toBe(404);
  expect(response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  await app.close();
});

it("drains its own pool without closing another server's borrowed pool at the same URL", async () => {
  const env = silentProductionEnv;
  const external = createDb(env.DATABASE_URL);
  const externalEnd = vi.spyOn(external.$client, "end");
  const owner = await buildApp({ env });
  const ownedEnd = vi.spyOn(owner.db.$client, "end");
  const borrower = await buildApp({ env, db: external });
  try {
    await Promise.all([owner.ready(), borrower.ready()]);
    expect(owner.db.$client).not.toBe(external.$client);
    expect(borrower.db.$client).toBe(external.$client);
    await Promise.all([owner.close(), borrower.close()]);
    expect(ownedEnd).toHaveBeenCalledExactlyOnceWith({ timeout: 5 });
    expect(externalEnd).not.toHaveBeenCalled();
  } finally {
    await external.$client.end();
  }
});
