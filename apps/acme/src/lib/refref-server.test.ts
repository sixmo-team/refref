import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeJwt } from "jose";
import {
  clearIntegrationState,
  paymentInputSchema,
  recordDemoPayment,
  registerAcmeSignup,
  revokeRefRefReward,
  widgetToken,
} from "./refref-server";
import type { User } from "./state";
let calls: Array<{ path: string; body: Record<string, unknown> }>;
const config = {
  projectId: "project",
  programId: "program",
  apiKey: "backend-key",
  clientSecret: "backend-signing-secret",
};
const user = (): User => ({
  id: "user",
  name: "Demo User",
  email: "user@example.test",
  password: "password",
  createdAt: new Date("2026-01-01T00:00:00Z"),
});
beforeEach(() => {
  clearIntegrationState();
  vi.stubEnv("REFREF_PROJECT_ID", config.projectId);
  vi.stubEnv("REFREF_PROGRAM_ID", config.programId);
  vi.stubEnv("REFREF_API_KEY", config.apiKey);
  vi.stubEnv("REFREF_CLIENT_SECRET", config.clientSecret);
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (
        url: string,
        options: { body?: string; headers: Record<string, string> },
      ) => {
        expect(options.headers["X-Api-Key"]).toBe(config.apiKey);
        const path = new URL(url).pathname.replace("/v1", "");
        const body = JSON.parse(options.body ?? "{}") as Record<
          string,
          unknown
        >;
        calls.push({ path, body });
        const result = {
          "/enrollments": { enrollmentId: "enrollment", programId: "program" },
          "/referral-codes": { refCodeId: "code", programId: "program" },
          "/track/events": { eventId: "event" },
          "/subscriptions/facts": {
            subscriptionFactId: "fact",
            subscriptionId: "subscription",
          },
          "/evidence/paid-history": { evidenceId: "evidence" },
        }[path];
        return Response.json({ success: true, participantId: "participant", ...result });
      },
    ),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const signups = () =>
  calls.filter((c) => c.path === "/track/events" && c.body.type === "signup");
describe("ACME trusted backend integration", () => {
  it("serializes concurrent signup delivery with one payload", async () => {
    const account = user();
    await Promise.all([
      registerAcmeSignup(account, "hdl_browser"),
      registerAcmeSignup(account, "hdl_later"),
    ]);
    const submissions = signups();
    expect(submissions).toHaveLength(2);
    expect(submissions[1]?.body).toEqual(submissions[0]?.body);
  });

  // A retry sends the first payload, so it converges. It never reads the
  // browser's current cookie.
  it.each([
    ["signup", "/track/events"],
    ["commencement", "/subscriptions/facts"],
  ] as const)("a %s retry sends the first payload", async (kind, path) => {
    let handle = "hdl_first";
    const account = user();
    if (kind === "commencement") await registerAcmeSignup(account);
    const originalFetch = fetch;
    let acknowledgementLost = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const result = await originalFetch(url, init);
      if (url.endsWith(path) && !acknowledgementLost) {
        acknowledgementLost = true;
        throw new Error("acknowledgement lost");
      }
      return result;
    });
    const send = () =>
      kind === "signup"
        ? registerAcmeSignup(account, handle)
        : recordDemoPayment(account, {
            planId: "basic",
            requestId: "00000000-0000-4000-8000-000000000011",
          });
    await expect(send()).rejects.toThrow("acknowledgement lost");
    handle = "hdl_later";
    if (kind === "commencement") {
      await expect(recordDemoPayment(account, {
        planId: "pro",
        requestId: "00000000-0000-4000-8000-000000000011",
      })).rejects.toThrow("another plan");
    }
    await send();
    const submissions = calls.filter((c) => c.path === path);
    expect(submissions).toHaveLength(2);
    expect(submissions[1]?.body).toEqual(submissions[0]?.body);
  });

  it("names the user as an individual participant and actor, and enrolls it by kind and external ID before Widget use", async () => {
    const account = user();
    await expect(widgetToken(account)).rejects.toThrow(
      "has not completed RefRef registration",
    );
    await registerAcmeSignup(account);
    const participant = { kind: "individual", externalId: "user" };
    // No identity registration call: enrollment resolves or creates the participant.
    expect(calls.map((c) => c.path)).toEqual([
      "/enrollments",
      "/referral-codes",
      "/track/events",
    ]);
    expect(calls.find((c) => c.path === "/enrollments")?.body).toEqual({
      projectId: config.projectId,
      participant,
      programId: config.programId,
    });
    expect(calls.find((c) => c.path === "/referral-codes")?.body).toEqual({
      projectId: config.projectId,
      participant,
      programId: config.programId,
    });
    const signup = calls.find((c) => c.body.type === "signup")?.body;
    expect(signup).toMatchObject({
      participant,
      actor: participant,
      sourceEventId: "signup:user",
    });
    const before = calls.length;
    vi.useFakeTimers({ toFake: ["Date"] });
    const token = await widgetToken(account);
    const claims = decodeJwt(token.token);
    // The token names the Program, which gives the Project.
    expect(claims).toMatchObject({
      sub: "user",
      participantKind: "individual",
      programId: config.programId,
      aud: "refref-widget",
      scope: "widget:read",
    });
    expect(claims).not.toHaveProperty("actorExternalUserId");
    expect(claims).not.toHaveProperty("projectId");
    expect(claims).not.toHaveProperty("iss");
    expect(claims.exp! - claims.iat!).toBe(900);
    vi.setSystemTime(Date.now() + 901_000);
    const fresh = decodeJwt((await widgetToken(account)).token);
    expect(fresh).toMatchObject({
      sub: account.id, programId: config.programId, scope: "widget:read",
      aud: "refref-widget", participantKind: "individual",
    });
    expect(account.refref?.projectId).toBe(config.projectId);
    expect(fresh.iat).toBeGreaterThan(claims.exp!);
    expect(fresh.exp! - fresh.iat!).toBe(900);
    expect(calls).toHaveLength(before);
  });
  // Account creation is the identity moment.
  it("identifies the browser's handle with the signup, and sends no browser data without one", async () => {
    await registerAcmeSignup(user(), "hdl_browser");
    expect(signups()[0]?.body).toMatchObject({
      identify: { handle: "hdl_browser" },
    });
    clearIntegrationState();
    calls = [];
    await registerAcmeSignup(user());
    expect(signups()[0]?.body).not.toHaveProperty("identify");
    expect(signups()[0]?.body).not.toHaveProperty("attributionEvidence");
  });
  it("uses server amounts, stable invoice retry and inherited subscription renewal without browser data", async () => {
    const account = user();
    await registerAcmeSignup(account, "hdl_browser");
    const first = {
      planId: "basic" as const,
      requestId: "00000000-0000-4000-8000-000000000001",
    };
    await Promise.all([
      recordDemoPayment(account, first),
      recordDemoPayment(account, first),
    ]);
    const submissions = calls.filter(
      (c) => c.path === "/track/events" && c.body.type === "purchase",
    );
    expect(submissions).toHaveLength(2);
    expect(submissions[0]?.body).toEqual(submissions[1]?.body);
    expect(submissions[0]?.body).toMatchObject({
      participant: { kind: "individual", externalId: "user" },
      actor: { kind: "individual", externalId: "user" },
    });
    // Only the signup identifies the browser; later facts carry no browser data.
    expect(submissions[0]?.body).not.toHaveProperty("identify");
    expect(
      calls.find((c) => c.path === "/subscriptions/facts")?.body,
    ).not.toHaveProperty("attributionEvidence");
    expect(submissions[0]?.body.purchase).toMatchObject({
      paidAmountMinor: "999",
      currency: "USD",
      externalSubscriptionId: "acme-sub:user:basic",
    });
    expect(calls.filter((c) => c.path === "/subscriptions/facts")).toHaveLength(
      1,
    );
    await recordDemoPayment(account, {
      ...first,
      requestId: "00000000-0000-4000-8000-000000000002",
    });
    expect(calls.filter((c) => c.path === "/subscriptions/facts")).toHaveLength(
      1,
    );
    // One participant proof per payment, from signup, with no rule lookup.
    const histories = calls.filter((c) => c.path === "/evidence/paid-history");
    expect(calls.some((c) => c.path.startsWith("/reward-rules"))).toBe(false);
    expect(new Set(histories.map((c) => c.body.sourceEvidenceId)).size).toBe(2);
    const latest = histories.at(-1)?.body;
    expect(latest).not.toHaveProperty("ruleId");
    expect(latest?.participant).toEqual({
      kind: "individual",
      externalId: "user",
    });
    expect(latest?.coverage).toMatchObject({
      from: account.createdAt.toISOString(),
      complete: true,
      purchaseKeys: expect.arrayContaining([
        expect.objectContaining({
          externalResourceId:
            "acme-invoice:00000000-0000-4000-8000-000000000001",
        }),
        expect.objectContaining({
          externalResourceId:
            "acme-invoice:00000000-0000-4000-8000-000000000002",
        }),
      ]) as unknown,
    });
    expect(
      paymentInputSchema.safeParse({ ...first, paidAmountMinor: "1" }).success,
    ).toBe(false);
  });
  it("does not start a subscription before registration or in another project", async () => {
    const account = user();
    const order = { planId: "pro" as const, requestId: crypto.randomUUID() };
    await expect(recordDemoPayment(account, order)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await registerAcmeSignup(account);
    const before = calls.length;
    vi.stubEnv("REFREF_PROJECT_ID", "another");
    await expect(recordDemoPayment(account, order)).rejects.toThrow();
    await expect(widgetToken(account)).rejects.toThrow();
    expect(calls).toHaveLength(before);
  });

  it.each([
    ["basic", "999"],
    ["pro", "2999"],
    ["enterprise", "9999"],
  ] as const)("charges only the %s catalog price", async (planId, amount) => {
    const account = user();
    await registerAcmeSignup(account);
    const receipt = await recordDemoPayment(account, { planId, requestId: crypto.randomUUID() });
    expect(receipt).toMatchObject({ amountMinor: amount, currency: "USD" });
    expect(calls.find((c) => c.body.type === "purchase")?.body.purchase).toMatchObject({
      paidAmountMinor: amount, commissionableAmountMinor: amount, currencyExponent: 2,
    });
  });

  it("never completes signup on a mismatched participant or a missing event receipt", async () => {
    const original = fetch;
    for (const receipt of [
      { eventId: "event", participantId: "other" },
      { participantId: "participant" },
      { eventId: " ", participantId: "participant" },
    ]) {
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        url.endsWith("/track/events")
          ? Promise.resolve(Response.json({ success: true, ...receipt }))
          : original(url, init),
      );
      const account = user();
      await expect(registerAcmeSignup(account)).rejects.toThrow();
      expect(account.refref).toBeUndefined();
    }
  });

  it("retries an unconfirmed history exactly and includes each invoice once on renewal", async () => {
    const account = user();
    await registerAcmeSignup(account);
    const original = fetch;
    let lost = true;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const response = await original(url, init);
      if (lost && url.endsWith("/evidence/paid-history")) {
        lost = false;
        return Response.json({ success: true });
      }
      return response;
    });
    const order = { planId: "pro" as const, requestId: crypto.randomUUID() };
    await expect(recordDemoPayment(account, order)).rejects.toThrow();
    const [first, retry] = await Promise.all([
      recordDemoPayment(account, order),
      recordDemoPayment(account, order),
    ]);
    expect(first).toEqual(retry);
    const next = await recordDemoPayment(account, { ...order, requestId: crypto.randomUUID() });
    expect(next.invoiceId).not.toBe(first.invoiceId);
    expect(next.externalSubscriptionId).toBe(first.externalSubscriptionId);
    expect(calls.filter((c) => c.path === "/subscriptions/facts")).toHaveLength(1);
    const proofs = calls.filter((c) => c.path === "/evidence/paid-history");
    expect(proofs[1]).toEqual(proofs[0]);
    expect(proofs[2]).toEqual(proofs[0]);
    expect(proofs.at(-1)?.body.coverage).toMatchObject({
      from: account.createdAt.toISOString(),
      complete: true,
      purchaseKeys: [
        { resourceType: "invoice", externalResourceId: first.invoiceId },
        { resourceType: "invoice", externalResourceId: next.invoiceId },
      ],
    });
    for (const { body } of calls) {
      expect(JSON.stringify(body)).not.toContain(account.email);
      expect(JSON.stringify(body)).not.toContain(account.name);
    }
    const other = { ...account, id: "another" };
    const before = calls.length;
    await expect(recordDemoPayment(other, order)).rejects.toThrow();
    expect(calls).toHaveLength(before);
  });

  it("never sends a workspace key or signup to a non-demo API origin", async () => {
    for (const url of ["https://service.test", "http://localhost:3001@service.test", "http://api:3001/?log="]) {
      vi.stubEnv("REFREF_API_URL", url);
      await expect(registerAcmeSignup(user())).rejects.toThrow("demo origin");
    }
    expect(calls).toHaveLength(0);
    vi.stubEnv("REFREF_API_URL", "http://api:3001");
    const account = user();
    await registerAcmeSignup(account);
    expect(account.refref?.participantId).toBe("participant");
  });

  it("only accepts the revocation receipt for this project and reward, not a generic 2xx", async () => {
    const receipt = {
      success: true, id: "reward", projectId: "project", fulfillmentStatus: "revoked",
      delivery: { status: "revoked" }, revocation: { id: "ack" },
    };
    for (const body of [
      { success: true }, { ...receipt, projectId: "other" }, { ...receipt, id: "another" },
      { ...receipt, fulfillmentStatus: "revocation_pending" }, { ...receipt, revocation: null },
    ]) {
      vi.stubGlobal("fetch", async () => Response.json(body));
      await expect(revokeRefRefReward("reward")).rejects.toThrow();
    }
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(new URL(url).pathname).toBe("/v1/rewards/reward/revocation");
      assert(typeof init.body === "string");
      expect(JSON.parse(init.body)).toEqual({ projectId: "project" });
      return Response.json(receipt);
    });
    await expect(revokeRefRefReward("reward")).resolves.toBeUndefined();
  });

  // A code outside the /v1 enum is not named; the status still identifies it.
  it.each([
    ["ENVIRONMENT_MISMATCH", "(403 ENVIRONMENT_MISMATCH)"],
    ["environment_mismatch", "(403)"],
  ])("reports a refusal with the code %s as %s", async (code, text) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 403,
        json: async () => ({
          error: { code, message: "Refused.", requestId: "req_acme" },
        }),
      })),
    );
    await expect(registerAcmeSignup(user())).rejects.toThrow(
      `RefRef operation /enrollments failed ${text}.`,
    );
  });
});
