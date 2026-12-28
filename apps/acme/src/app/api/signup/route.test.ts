import { NextRequest } from "next/server";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { clearAllData, createSession, getUserByEmail } from "@/lib/state";
import { clearIntegrationState } from "@/lib/refref-server";
import { POST as login } from "../login/route";
import { POST as logout } from "../logout/route";
import { GET as me } from "../me/route";
import { POST as purchase } from "../purchase/route";
import { GET as token } from "../refref/token/route";
import { POST as signup } from "./route";

const credentials = { email: "buyer@example.test", password: "password" };
const form = { ...credentials, name: "Buyer", referralConsent: true };
const order = { planId: "pro", requestId: "00000000-0000-4000-8000-000000000001" };
function request(path: string, body?: unknown, cookie = "", headers = {}) {
  return new NextRequest(`https://store.test/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", cookie, ...headers },
    body: JSON.stringify(body),
  });
}

const factSchema = z.record(z.string(), z.unknown());
const facts: Record<string, unknown>[] = [];
let unavailable: string | undefined;

beforeEach(() => {
  clearAllData();
  clearIntegrationState();
  vi.stubEnv("REFREF_PROJECT_ID", "project");
  vi.stubEnv("REFREF_PROGRAM_ID", "program");
  vi.stubEnv("REFREF_API_KEY", "demo-key");
  vi.stubEnv("REFREF_CLIENT_SECRET", "demo-secret");
  facts.length = 0;
  unavailable = undefined;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    assert(typeof init.body === "string");
    facts.push(factSchema.parse(JSON.parse(init.body)));
    const path = new URL(url).pathname;
    if (path === unavailable) throw new Error("private upstream failure");
    const result = {
      "/v1/enrollments": { enrollmentId: "enrollment", programId: "program" },
      "/v1/referral-codes": { refCodeId: "code", programId: "program" },
      "/v1/track/events": { eventId: "event" },
      "/v1/subscriptions/facts": { subscriptionFactId: "fact", subscriptionId: "sub" },
      "/v1/evidence/paid-history": { evidenceId: "evidence" },
    }[path];
    return Response.json({ success: true, participantId: "participant", ...result });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function expectDenied(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.has("set-cookie")).toBe(false);
  const body = await response.text();
  expect(body).not.toContain("private upstream failure");
  expect(body).not.toContain(credentials.email);
}

async function expectStoreDenied(cookie: string, status: number) {
  const before = facts.length;
  await expectDenied(me(request("me", undefined, cookie)), status);
  await expectDenied(await token(request("refref/token", undefined, cookie)), status);
  await expectDenied(await purchase(request("purchase", order, cookie)), status);
  expect(facts).toHaveLength(before);
}

it.each(["/v1/enrollments", "/v1/track/events"])(
  "keeps an interrupted %s signup private and resumes only for its owner",
  async (path) => {
    unavailable = path;
    await expectDenied(await signup(request("signup", form, "refref_handle=first")), 503);
    const original = getUserByEmail(form.email)!;
    expect(original.refref).toBeUndefined();
    const before = facts.length;
    await expectStoreDenied("", 401);
    await expectStoreDenied(`session=${createSession(original.id).id}`, 409);
    const impostor = { ...form, password: "wrong" };
    await expectDenied(await login(request("login", { ...credentials, email: "other@example.test" })), 401);
    await expectDenied(await login(request("login", impostor)), 401);
    await expectDenied(await login(request("login", credentials)), 409);
    await expectDenied(await signup(request("signup", impostor)), 401);
    expect(facts).toHaveLength(before);

    unavailable = undefined;
    const retry = await signup(request("signup", { ...form, name: "Changed" }, "refref_handle=later"));
    expect(retry.status).toBe(201);
    const expected = { id: original.id, name: form.name, email: form.email };
    expect(await retry.json()).toEqual({ success: true, user: expected });
    expect(original.refref).toEqual({ projectId: "project", programId: "program", participantId: "participant" });
    const signups = facts.filter((fact) => fact.type === "signup");
    expect(signups.at(-1)).toMatchObject({
      sourceEventId: `signup:${original.id}`,
      occurredAt: original.createdAt.toISOString(),
      identify: { handle: "first" },
    });
    if (path === "/v1/track/events") expect(signups[1]).toEqual(signups[0]);
    await expectDenied(await signup(request("signup", { ...form, name: "Changed" })), 400);
    const signedIn = await login(request("login", credentials));
    expect(signedIn.status).toBe(200);
    const cookie = `session=${signedIn.cookies.get("session")!.value}`;
    expect(await me(request("me", undefined, cookie)).json()).toEqual({
      user: expected,
      storageBonusMb: 0,
    });
  },
);

it("rejects a pending signup in another program without submitting a new identity", async () => {
  unavailable = "/v1/enrollments";
  await expectDenied(await signup(request("signup", form)), 503);
  const before = facts.length;
  vi.stubEnv("REFREF_PROGRAM_ID", "another");
  unavailable = undefined;
  await expectDenied(await signup(request("signup", form)), 409);
  expect(facts).toHaveLength(before);
});

it("keeps credential failures private when the demo configuration is unavailable", async () => {
  const response = await signup(request("signup", form));
  const cookie = `session=${response.cookies.get("session")!.value}`;
  vi.stubEnv("REFREF_PROJECT_ID", "");
  await expectStoreDenied("", 401);
  await expectStoreDenied(cookie, 503);
  await expectDenied(await login(request("login", { ...credentials, password: "wrong" })), 401);
  await expectDenied(await login(request("login", credentials)), 503);
});

it.each([undefined, false])("does not identify from a cookie without opt-in (%s)", async (referralConsent) => {
  const response = await signup(request("signup", { ...form, referralConsent }, "refref_handle=prior"));
  expect(response.status).toBe(201);
  expect(facts.find((fact) => fact.type === "signup")).not.toHaveProperty("identify");
  expect(response.cookies.get("refref_handle")?.maxAge).toBe(0);
});

it("does not send a frozen handle without renewed permission on retry", async () => {
  unavailable = "/v1/track/events";
  await expectDenied(await signup(request("signup", form, "refref_handle=first")), 503);
  const before = facts.length;
  unavailable = undefined;
  await expectDenied(await signup(request("signup", { ...form, referralConsent: false })), 409);
  expect(facts).toHaveLength(before);
  const resumed = await signup(request("signup", form, "refref_handle=changed"));
  expect(resumed.status).toBe(201);
  expect(facts.at(-1)).toEqual(facts[before - 1]);
});

it("does not pass through arbitrary contact data in a handle cookie", async () => {
  const response = await signup(request("signup", form, "refref_handle=private%40example.test"));
  expect(response.status).toBe(201);
  expect(facts.find((fact) => fact.type === "signup")).not.toHaveProperty("identify");
});

it("does not bind an earlier cookie after a failed handoff", async () => {
  const response = await signup(request("signup", form, "refref_handle=old", { "X-Acme-Skip-Handle": "1" }));
  expect(response.status).toBe(201);
  expect(facts.find((fact) => fact.type === "signup")).not.toHaveProperty("identify");
});

it.each(["REFREF_PROJECT_ID", "REFREF_PROGRAM_ID"])(
  "does not carry a session or issue another under a different %s",
  async (setting) => {
    const registered = await signup(request("signup", form));
    const cookie = `session=${registered.cookies.get("session")!.value}`;
    vi.stubEnv(setting, "other");
    await expectStoreDenied(cookie, 409);
    await expectDenied(await login(request("login", credentials)), 409);
    await expectDenied(await signup(request("signup", form)), 409);
  },
);

it("expires the session at 24 hours and invalidates replaced and logged-out cookies", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const response = await signup(request("signup", form));
  expect(response.cookies.get("session")).toMatchObject({
    maxAge: 86400, secure: true, httpOnly: true, sameSite: "lax", path: "/",
  });
  const cookie = `session=${response.cookies.get("session")!.value}`;
  vi.setSystemTime(start + 86_399_999);
  expect(me(request("me", undefined, cookie)).status).toBe(200);
  vi.setSystemTime(start + 86_400_000);
  await expectStoreDenied(cookie, 401);
  const first = await login(request("login", credentials));
  const old = `session=${first.cookies.get("session")!.value}`;
  const next = await login(request("login", credentials, old));
  await expectStoreDenied(old, 401);
  const current = `session=${next.cookies.get("session")!.value}`;
  const out = await logout(request("logout", {}, current));
  expect(out.cookies.get("session")?.maxAge).toBe(0);
  await expectStoreDenied(current, 401);
});

it("refuses an old tab and acknowledges only a complete purchase with its original plan", async () => {
  const response = await signup(request("signup", form));
  const cookie = `session=${response.cookies.get("session")!.value}`;
  const stale = { "X-Acme-User": "previous" };
  await expectDenied(await token(request("refref/token", undefined, cookie, stale)), 409);
  await expectDenied(await logout(request("logout", {}, cookie, stale)), 409);
  expect(me(request("me", undefined, cookie)).status).toBe(200);
  await expectDenied(await purchase(request("purchase", order, cookie, stale)), 409);
  expect(facts.some((fact) => fact.kind === "subscription.started")).toBe(false);
  unavailable = "/v1/evidence/paid-history";
  await expectDenied(await purchase(request("purchase", order, cookie)), 503);
  unavailable = undefined;
  const retry = await purchase(request("purchase", order, cookie));
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({ success: true, amountMinor: "2999", invoiceId: `acme-invoice:${order.requestId}` });
  const before = facts.length;
  await expectDenied(await purchase(request("purchase", { ...order, planId: "basic" }, cookie)), 409);
  expect(facts).toHaveLength(before);
});

it("replays one invoice when a lost acknowledgement is retried with another UUID spelling", async () => {
  const response = await signup(request("signup", form));
  const cookie = `session=${response.cookies.get("session")!.value}`;
  const requestId = "abcdef00-0000-4000-8000-000000000001";
  const send = (id: string, planId = "pro") =>
    purchase(request("purchase", { requestId: id, planId }, cookie));
  unavailable = "/v1/evidence/paid-history";
  await expectDenied(await send(requestId), 503);
  unavailable = undefined;
  const retry = await send(requestId.toUpperCase());
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({ invoiceId: `acme-invoice:${requestId}` });
  const proofs = facts.filter((fact) => fact.coverage);
  expect(proofs).toHaveLength(2);
  expect(proofs[1]).toEqual(proofs[0]);
  await expectDenied(await send(requestId.toUpperCase(), "basic"), 409);
});
