import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearAllData, createSession, createUser } from "@/lib/state";

import { POST as login } from "./login/route";
import { POST as purchase } from "./purchase/route";
import { POST as signup } from "./signup/route";

const routes = { login, purchase, signup };
let session: string;

beforeEach(() => {
  clearAllData();
  vi.stubEnv("REFREF_PROJECT_ID", "project");
  vi.stubEnv("REFREF_PROGRAM_ID", "program");
  vi.stubEnv("REFREF_API_KEY", "demo-key");
  vi.stubEnv("REFREF_CLIENT_SECRET", "demo-secret");
  const user = createUser("buyer@example.test", "password", "Buyer");
  user.refref = { projectId: "project", programId: "program", participantId: "buyer" };
  session = createSession(user.id).id;
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(Object.entries(routes))(
  "/api/%s returns 400 for an empty or malformed JSON body",
  async (path, post) => {
    for (const body of ["", "{"]) {
      const response = await post(
        new NextRequest(`http://127.0.0.1:43210/api/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: `session=${session}` },
          body,
        }),
      );
      expect(response.status).toBe(400);
    }
  },
);

it("rejects amounts, unknown plans and non-UUID request IDs before intake", async () => {
  const order = { planId: "pro", requestId: crypto.randomUUID() };
  for (const body of [
    { ...order, amount: 29.991 },
    { ...order, paidAmountMinor: "1" },
    { ...order, planId: 29.991 },
    { ...order, planId: "trial" },
    { ...order, requestId: "not-an-id" },
  ]) {
    const response = await purchase(new NextRequest("https://store.test/api/purchase", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `session=${session}` },
      body: JSON.stringify(body),
    }));
    expect(response.status).toBe(400);
  }
  expect(fetch).not.toHaveBeenCalled();
});
