import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { expect, it, vi } from "vitest";
import { refrefAnalytics } from "./plugin";
import type { RefRefPluginOptions, SignupTrackingData } from "./types";

const baseURL = "http://localhost:3000";
const options = { apiKey: "fixture-key", apiUrl: "http://127.0.0.1:4310/tracking", productId: "shop" };
const headers = {
  origin: baseURL,
  "content-type": "application/json",
  cookie: "refref_refcode=old%32; refref-refcode=fresh; refref_handle=hdl_1",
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

it.each([false, true])("runs the chosen callback once on signup (disabled=%s)", async (disabled) => {
  const signups: SignupTrackingData[] = [];
  const auth = setup({
    disableSignupTracking: disabled,
    cookieName: "refref_refcode",
    customSignupTrack: async (data) => {
      signups.push(data);
      throw new Error(data.email);
    },
  });
  const body = { email: "signup@example.test", name: "Fixture", password: randomUUID() };
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const signup = await auth.api.signUpEmail({ body, headers });
    const signin = await auth.handler(new Request(`${baseURL}/api/auth/sign-in/email`, {
      method: "POST", headers, body: JSON.stringify(body),
    }));
    expect(signin.status).toBe(200);
    expect(signups).toHaveLength(disabled ? 0 : 1);
    if (!disabled) {
      expect(signups[0]).toMatchObject({
        userId: signup.user.id, email: body.email, name: body.name, productId: "shop", refcode: "old2",
      });
    }
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/signup@example|Fixture|fixture-key/);
  } finally {
    log.mockRestore();
  }
});

it("fails locally for a missing API destination, even with a custom callback", () => {
  expect(() => refrefAnalytics({ ...options, apiUrl: "", customSignupTrack: async () => {} })).toThrow();
});
