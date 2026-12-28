import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { memoryAdapter } from "better-auth/adapters/memory";
import { expect, it, onTestFinished, vi } from "vitest";
import { refrefAnalytics } from "./plugin";
import type { RefRefPluginOptions, SignupTrackingData } from "./types";

const baseURL = "http://localhost:3000";
const options = { apiKey: "fixture-key", apiUrl: "https://api.example.test/tracking", productId: "shop" };
const headers = {
  origin: baseURL,
  "content-type": "application/json",
  cookie: "refref_refcode=old%32; refref-refcode=FROM%2FLINK; refref_handle=hdl_1",
};

function setup(overrides: Partial<RefRefPluginOptions>) {
  return betterAuth({
    baseURL,
    secret: randomUUID(),
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true },
    telemetry: { enabled: false },
    plugins: [refrefAnalytics({ ...options, ...overrides })],
  });
}

async function signupReceiver() {
  const posts: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    posts.push({ path: req.url, body: JSON.parse(body) });
    res.end('{"eventId":"evt"}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  return { apiUrl: `http://127.0.0.1:${address.port}`, posts };
}

it.each([
  { title: "signup with code", cookieName: "refref_refcode", code: "old2", disabled: false },
  { title: "signup without code", cookieName: "absent", code: undefined, disabled: false },
  { title: "disabled signup", cookieName: "refref_refcode", code: "old2", disabled: true },
])("registers the private plugin hook: $title", async ({ cookieName, code, disabled }) => {
  const { apiUrl, posts } = await signupReceiver();
  const auth = setup({ apiUrl, cookieName, disableSignupTracking: disabled });
  expect(auth.api).not.toHaveProperty("refrefClient");
  const body = { email: "signup@example.test", name: "Fixture", password: randomUUID() };
  const signup = await auth.api.signUpEmail({ body, headers });
  expect(signup.user.email).toBe(body.email);
  expect(posts).toStrictEqual(disabled ? [] : [{
    path: "/v1/track/signup",
    body: {
      timestamp: expect.any(String), productId: "shop",
      payload: { userId: signup.user.id, email: body.email, name: body.name, ...(code && { refcode: code }) },
    },
  }]);
});

it.each([
  { title: "HTTP creation", direct: false, disabled: false, fails: false },
  { title: "disabled", direct: false, disabled: true, fails: false },
  { title: "failing tracker", direct: false, disabled: false, fails: true },
  { title: "direct creation", direct: true, disabled: false, fails: false },
  { title: "direct callback failure", direct: true, disabled: false, fails: true },
])("runs the chosen callback only on signup: $title", async ({ direct, disabled, fails }) => {
  const { apiUrl, posts } = await signupReceiver();
  const signups: SignupTrackingData[] = [];
  const manual = direct && fails;
  const auth = setup({
    apiUrl,
    disableSignupTracking: disabled,
    ...(manual && { cookieName: "refref_refcode" }),
    customSignupTrack: async (data) => {
      signups.push(data);
      if (fails) throw new Error(data.email);
    },
  });
  const body = { email: "signup@example.test", name: "Fixture", password: randomUUID() };
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const request = (path: string) => new Request(`${baseURL}/api/auth/${path}`, {
      method: "POST", headers, body: JSON.stringify(body),
    });
    const signup = direct
      ? await auth.api.signUpEmail({ body, headers, asResponse: true })
      : await auth.handler(request("sign-up/email"));
    expect(signup.status).toBe(200);
    const { user } = await signup.json() as { user: { id: string } };
    expect(signups).toHaveLength(disabled ? 0 : 1);
    if (!disabled) {
      expect(signups[0]).toMatchObject({
        userId: user.id, email: body.email, name: body.name, productId: "shop", refcode: manual ? "old2" : "FROM/LINK",
      });
    }
    expect((await auth.handler(request("sign-in/email"))).status).toBe(200);
    expect(signups).toHaveLength(disabled ? 0 : 1);
    expect(posts).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/signup@example|Fixture|fixture-key/);
  } finally {
    log.mockRestore();
  }
});

it("rejects missing plugin key or product before tracking", () => {
  // @ts-expect-error JavaScript callers may omit the key.
  expect(() => refrefAnalytics({ apiUrl: options.apiUrl, productId: "shop" })).toThrow();
  // @ts-expect-error JavaScript callers may omit the product.
  expect(() => refrefAnalytics({ apiUrl: options.apiUrl, apiKey: options.apiKey })).toThrow();
  expect(() => refrefAnalytics({ ...options, productId: " " })).toThrow();
});

it("fails locally for a missing API destination, even with a custom callback", () => {
  expect(() => refrefAnalytics({ ...options, apiUrl: "", customSignupTrack: async () => {} })).toThrow();
});

it("tracks a user created by middleware exactly once with the decoded referral cookie", async () => {
  const events: SignupTrackingData[] = [];
  const auth = betterAuth({
    baseURL,
    secret: randomUUID(),
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    telemetry: { enabled: false },
    plugins: [refrefAnalytics({ ...options, customSignupTrack: async event => { events.push(event); } })],
    hooks: {
      before: createAuthMiddleware(async ctx => {
        if (ctx.path === "/ok") await ctx.context.internalAdapter.createUser({
          name: "Fixture", email: "middleware@example.test", emailVerified: true,
        }, { method: "email-password" });
      }),
    },
  });
  await auth.api.ok({ headers });
  expect(events).toEqual([expect.objectContaining({ email: "middleware@example.test", refcode: "FROM/LINK" })]);
});
