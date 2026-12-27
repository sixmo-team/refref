import { NextRequest } from "next/server";
import { Webhook } from "standardwebhooks";
import { beforeEach, expect, it, vi } from "vitest";
import { createUser as createAccount, clearAllData } from "@/lib/state";
import { bonusStorage, clearStorageGrants } from "@/lib/storage";
import { verifyRefRefSignature } from "@/lib/webhook-signature";

const secret = `whsec_${Buffer.from("the secret of the ACME test endpoint").toString("base64")}`;
vi.mock("@/lib/refref-runtime-config", () => ({
  getRefRefConfig: () => ({ webhookSecret: secret, projectId: "prj_1", programId: "prg_1" }),
}));
const revoke = vi.hoisted(() => vi.fn<(rewardId: string) => Promise<void>>());
vi.mock("@/lib/refref-server", () => ({ revokeRefRefReward: revoke }));
import { POST } from "./route";

beforeEach(() => {
  clearAllData();
  clearStorageGrants();
  revoke.mockReset().mockResolvedValue(undefined);
});

function createUser(...args: Parameters<typeof createAccount>) {
  const user = createAccount(...args);
  user.refref = { projectId: "prj_1", programId: "prg_1", participantId: "ptc_1" };
  return user;
}

/** Standard Webhooks headers from the reference library. */
const sign = (body: string, key = secret, at = new Date()) => ({
  "webhook-id": "wev_1",
  "webhook-timestamp": Math.floor(at.getTime() / 1000).toString(),
  "webhook-signature": new Webhook(key).sign("wev_1", at, body),
});

const event = (
  userId: string,
  overrides: Record<string, unknown> = {},
  type = "reward.earned",
) => ({
  id: "wev_1",
  type,
  apiVersion: "2026-10-04",
  occurredAt: "2026-10-02T12:00:00.000Z",
  projectId: "prj_1",
  environment: "live",
  data: {
    reward: {
      id: "erw_1",
      projectId: "prj_1",
      programId: "prg_1",
      ruleId: "bfr_1",
      termsVersionId: "rtv_1",
      eventId: "evt_1",
      beneficiaryRole: "referee",
      beneficiary: {
        participantId: "ptc_1",
        kind: "individual",
        externalId: userId,
      },
      benefitKind: "custom",
      money: null,
      discount: null,
      custom: {
        quantity: 500,
        customUnitId: "cun_1",
        unitKey: "storage_mb",
        unitName: "MB of storage",
        unitNamePlural: "MB of storage",
        validityDays: null,
      },
      earnedAt: "2026-10-02T12:00:00.000Z",
      fulfillmentStatus: "pending",
      fulfillment: null,
      revocation: null,
      delivery: {
        method: "operator",
        status: "pending",
        reason: "awaiting_operator",
      },
      void: type === "reward.voided" ? {
        id: "rvd_1", reasonCode: "fraud", reason: "Duplicate account.",
        voidedAt: "2026-10-03T12:00:00.000Z",
      } : null,
      ...overrides,
    },
  },
});

function post(body: string, headers: Record<string, string> = sign(body)) {
  return POST(
    new NextRequest("http://127.0.0.1:3003/refref/webhook", {
      method: "POST",
      headers,
      body,
    }),
  );
}

it("grants the storage of a signed custom reward once, however often it arrives", async () => {
  const user = createUser("ana@example.test", "pw", "Ana");
  const body = JSON.stringify(event(user.id));
  expect((await post(body)).status).toBe(204);
  expect((await post(body)).status).toBe(204);
  expect(bonusStorage(user.id)).toBe(500);
});

it("does not fulfill storage for incomplete registration or a different participant or program", async () => {
  const account = createAccount("pending@example.test", "pw", "Pending");
  const grant = event(account.id);
  const send = () => post(JSON.stringify(grant));
  expect((await send()).status).toBe(404);
  account.refref = { projectId: "prj_1", programId: "prg_1", participantId: "ptc_other" };
  expect((await send()).status).toBe(400);
  account.refref.participantId = "ptc_1";
  grant.data.reward.programId = "prg_other";
  expect((await send()).status).toBe(403);
  expect(bonusStorage(account.id)).toBe(0);
});

it("shares an accepted grant with the separately loaded dashboard route in the demo server", async () => {
  const user = createUser("recipient@example.test", "pw", "Recipient");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubGlobal("storageGrants", undefined);
  vi.stubGlobal("voidedRewards", undefined);
  try {
    // Separate Next route bundles evaluate the storage module independently.
    vi.resetModules();
    const receiver = await import("./route");
    const body = JSON.stringify(event(user.id));
    const reply = await receiver.POST(new NextRequest("http://localhost:3003/refref/webhook", {
      method: "POST", headers: sign(body), body,
    }));
    expect(reply.status).toBe(204);
    vi.resetModules();
    const dashboard = await import("@/lib/storage");
    expect(dashboard.bonusStorage(user.id)).toBe(500);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

it("refuses a body that the secret did not sign", async () => {
  const user = createUser("ana@example.test", "pw", "Ana");
  const body = JSON.stringify(event(user.id));
  expect(
    (await post(body, sign(body, "whsec_dGhlIG90aGVyIHNlY3JldCBvZiBhIHRlc3Q=")))
      .status,
  ).toBe(401);
  expect((await post(body, {})).status).toBe(401);
  // Another ID than the signed one fails too.
  expect(
    (await post(body, { ...sign(body), "webhook-id": "wev_2" })).status,
  ).toBe(401);
  expect(
    (await post(body, sign(body, secret, new Date(Date.now() - 600_000))))
      .status,
  ).toBe(401);
  expect(bonusStorage(user.id)).toBe(0);
});

it("answers 404 for an unknown user, so RefRef retries", async () => {
  expect((await post(JSON.stringify(event("nobody")))).status).toBe(404);
});

it("answers 202 to Rewards that it does not grant, and 204 to other events", async () => {
  const user = createUser("ana@example.test", "pw", "Ana");
  const credit = event(user.id, {
    benefitKind: "credit",
    custom: null,
    money: {
      amountMinor: "100",
      netAmountMinor: "100",
      currency: "USD",
      currencyExponent: 2,
    },
  });
  const group = event(user.id, {
    beneficiary: { participantId: "ptc_2", kind: "group", externalId: user.id },
  });
  for (const body of [JSON.stringify(credit), JSON.stringify(group)])
    expect((await post(body)).status).toBe(202);
  const other = JSON.stringify({
    id: "wev_2",
    type: "participant.created",
    data: { participant: { participantId: "ptc_1" } },
  });
  expect((await post(other)).status).toBe(204);
  expect(bonusStorage(user.id)).toBe(0);
});

it("takes back the storage of a voided Reward after RefRef records the revocation", async () => {
  const user = createUser("ana@example.test", "pw", "Ana");
  await post(JSON.stringify(event(user.id)));
  const voided = JSON.stringify(event(user.id, {}, "reward.voided"));
  revoke.mockRejectedValueOnce(new Error("down"));
  expect((await post(voided)).status).toBe(502);
  expect(bonusStorage(user.id)).toBe(500);
  expect((await post(voided)).status).toBe(204);
  expect(revoke).toHaveBeenLastCalledWith("erw_1");
  expect(bonusStorage(user.id)).toBe(0);
  expect((await post(voided)).status).toBe(204);
  // A late or repeated `reward.earned` does not grant it again.
  expect((await post(JSON.stringify(event(user.id)))).status).toBe(202);
  expect(bonusStorage(user.id)).toBe(0);
  expect(revoke).toHaveBeenCalledTimes(2);
});

it("never grants a Reward that was voided before it was earned here", async () => {
  const user = createUser("ana@example.test", "pw", "Ana");
  expect(
    (await post(JSON.stringify(event(user.id, {}, "reward.voided")))).status,
  ).toBe(204);
  expect((await post(JSON.stringify(event(user.id)))).status).toBe(202);
  expect(bonusStorage(user.id)).toBe(0);
  expect(revoke).not.toHaveBeenCalled();
});

it("rejects malformed, cross-project and misdirected signed rewards before granting or revoking", async () => {
  const { id } = createUser("one@example.test", "pw", "One");
  const second = createUser("two@example.test", "pw", "Two");
  const send = async (value: unknown) => (await post(JSON.stringify(value))).status;
  for (const type of ["reward.earned", "reward.voided"]) {
    const source = event(id, {}, type);
    expect(await send({ ...source, projectId: "prj_other" })).toBe(403);
    expect(await send(event(id, { projectId: "prj_other" }, type))).toBe(403);
    expect(await send({ ...source, id: "wev_other" })).toBe(400);
    expect(await send({ ...source, data: {} })).toBe(400);
    expect(await send(event(id, { id: "" }, type))).toBe(400);
    const { custom } = source.data.reward;
    for (const quantity of [-1, 0, 0.1, 1_000_000_001])
      expect(await send(event(id, { custom: { ...custom, quantity } }, type))).toBe(400);
  }
  expect((await post("{not-json")).status).toBe(400);
  expect(await send(event(id, { custom: null }))).toBe(400);
  expect(await send(event(id, { void: null }, "reward.voided"))).toBe(400);
  expect(bonusStorage(id)).toBe(0);
  const grant = event(id);
  expect(await send(grant)).toBe(204);
  expect(await send(event(second.id))).toBe(400);
  expect(await send(event(second.id, {}, "reward.voided"))).toBe(400);
  const changed = { ...grant.data.reward.custom, quantity: 750 };
  expect(await send(event(id, { custom: changed }, "reward.voided"))).toBe(400);
  const wrongUnit = { ...grant.data.reward.custom, customUnitId: "cun_other" };
  expect(await send(event(id, { custom: wrongUnit }, "reward.voided"))).toBe(400);
  const wrongIdentity = { ...grant.data.reward.beneficiary, participantId: "ptc_other" };
  expect(await send(event(id, { beneficiary: wrongIdentity }, "reward.voided"))).toBe(400);
  expect(revoke).not.toHaveBeenCalled();
  expect(bonusStorage(second.id)).toBe(0);
  expect(bonusStorage(id)).toBe(500);
});

it("uses integer seconds and the exact signed bytes during rotation", () => {
  const body = '{"value":"é"}';
  const at = new Date("2026-10-04T12:00:00.900Z");
  for (const seconds of [-301, -300, 300, 301]) {
    const signed = sign(body, secret, new Date(at.valueOf() + 1000 * seconds));
    const headers = { id: signed["webhook-id"], timestamp: signed["webhook-timestamp"], signature: signed["webhook-signature"] };
    expect(verifyRefRefSignature(Buffer.from(body), headers, secret, at)).toBe(Math.abs(seconds) === 300);
    expect(verifyRefRefSignature(Buffer.from(body + " "), headers, secret, at)).toBe(false);
  }
});
it("accepts either signature during a secret rotation", () => {
  const body = "{}";
  const next = "whsec_bmV4dCBzZWNyZXQgb2YgdGhlIGVuZHBvaW50";
  const signed = sign(body);
  const headers = {
    id: signed["webhook-id"],
    timestamp: signed["webhook-timestamp"],
    signature: `${sign(body, next)["webhook-signature"]} ${signed["webhook-signature"]}`,
  };
  expect(verifyRefRefSignature(body, headers, secret)).toBe(true);
  expect(verifyRefRefSignature(body, headers, next)).toBe(true);
  expect(
    verifyRefRefSignature(
      body,
      headers,
      "whsec_dGhpcmQgc2VjcmV0IG9mIHRoZSBlbmRwb2ludA==",
    ),
  ).toBe(false);
});
