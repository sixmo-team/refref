import { afterEach, describe, expect, it, vi } from "vitest";
import { RefRefAPIClient, RefRefAPIError } from "./api-client";
afterEach(() => vi.unstubAllGlobals());
const fact = {
  projectId: "project",
  sourceEventId: "signup:stable",
  participant: { kind: "group" as const, externalId: "account-42" },
  actor: { kind: "individual" as const, externalId: "actor" },
  occurredAt: "2026-01-01T00:00:00Z",
};
const tracked = { success: true, eventId: "event", participantId: "prt" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
function stub(...responses: (Response | Error)[]) {
  const fetcher = vi.fn<Fetch>();
  for (const response of responses)
    if (response instanceof Error) fetcher.mockRejectedValueOnce(response);
    else fetcher.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
const client = () => new RefRefAPIClient("private-key", "https://api.example/");
const sentBody = (fetcher: ReturnType<typeof stub>, call = 0) =>
  JSON.parse(fetcher.mock.calls[call]?.[1].body as string) as unknown;

describe("canonical API client", () => {
  it.each([
    "",
    "/tracking",
    "https:api.example",
    "ftp://api.example",
    "https://user:secret@api.example",
    "https://api.example/?",
    "https://api.example/#token",
    "http://api.example",
    "http://127.0.0.1.example",
  ])("rejects unsafe credential destination %s", (base) => {
    expect(() => new RefRefAPIClient("key", base)).toThrow();
  });

  it.each([undefined, "staging", "production"])("requires HTTPS with NODE_ENV=%s", (mode) => {
    vi.stubEnv("NODE_ENV", mode);
    try {
      for (const host of ["127.0.0.1", "10.0.0.2"]) {
        expect(() => new RefRefAPIClient("key", `http://${host}`)).toThrow(TypeError);
      }
      expect(client()).toBeInstanceOf(RefRefAPIClient);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["test", "development"])("allows only local HTTP with NODE_ENV=%s", (mode) => {
    vi.stubEnv("NODE_ENV", mode);
    try {
      expect(new RefRefAPIClient("key", "http://127.0.0.1")).toBeInstanceOf(RefRefAPIClient);
      expect(() => new RefRefAPIClient("key", "http://api.example")).toThrow(TypeError);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses only the selected base path for custom facts and retries", async () => {
    const fetcher = stub(json({}, 503), json(tracked));
    const tenant = new RefRefAPIClient("key", "https://api.example/tenant///");
    const event = { ...fact, type: "custom_joined", sourceEventId: "joined:42" };
    await expect(tenant.trackCustomEvent(event)).resolves.toEqual(tracked);
    for (const [url, init] of fetcher.mock.calls) {
      expect(url).toBe("https://api.example/tenant/v1/track/events");
      expect(init.redirect).toBe("error");
      expect(JSON.parse(init.body as string)).toEqual(event);
    }
    await expect(
      tenant.trackCustomEvent({ ...event, type: "signup" }),
    ).rejects.toThrow();
    await expect(
      tenant.trackCustomEvent({ ...event, sourceEventId: "" }),
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("sends the participant and the actor separately with backend-only credentials", async () => {
    const fetcher = stub(json(tracked));
    await client().trackSignup(fact);
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.example/v1/track/events",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Api-Key": "private-key",
        },
      }),
    );
    expect(sentBody(fetcher)).toEqual({ ...fact, type: "signup" });
  });

  it("identifies a handle to a reference", async () => {
    const reference = { key: "digest" };
    const fetcher = stub(
      json({
        success: true,
        identificationId: "idn",
        handle: "hdl_1",
        identifiedAt: "2026-01-01T00:00:00.000Z",
        reference: {
          ...reference,
          expiresAt: "2026-01-02T00:00:00.000Z",
          resolvedAt: null,
        },
      }),
    );
    const body = { projectId: "project", handle: "hdl_1", reference };
    await client().deliver({ operation: "identify", body });
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.example/v1/identify");
    expect(sentBody(fetcher)).toEqual(body);
  });

  it.each([
    { handle: "hdl_other", participantId: "prt" },
    { handle: "hdl_1", participantId: " " },
    { handle: "hdl_1", identificationId: "", participantId: "prt" },
    { handle: "hdl_1", reference: { key: "digest", expiresAt: fact.occurredAt, resolvedAt: null } },
  ])("rejects an unrelated or incomplete handle receipt without retry: %o", async (receipt) => {
    const fetcher = stub(json({ success: true, identificationId: "idn", identifiedAt: fact.occurredAt, ...receipt }));
    await expect(client().identify({
      projectId: "project", participant: fact.participant, handle: "hdl_1",
    })).rejects.toMatchObject({ name: "RefRefAPIError", status: 200 });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("refuses an invalid body before it sends it", async () => {
    const fetcher = stub();
    await expect(
      client().identify({
        projectId: "project",
        handle: " ",
        reference: { key: "digest" },
      }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("retries an interrupted success body with the original fact", async () => {
    const interrupted = new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("disconnected")); },
    }));
    const fetcher = stub(interrupted, json(tracked));
    await expect(client().trackSignup(fact)).resolves.toEqual(tracked);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(sentBody(fetcher)).toEqual({ ...fact, type: "signup" });
    expect(fetcher.mock.calls[1]?.[1].body).toBe(fetcher.mock.calls[0]?.[1].body);
  });

  it.each([
    "private-upstream-body",
    JSON.stringify({ ...tracked, success: false }),
    JSON.stringify({ ...tracked, eventId: " " }),
    JSON.stringify({ ...tracked, participantId: "" }),
  ])("rejects malformed success receipts without retrying or exposing the body: %s", async (body) => {
    const fetcher = stub(new Response(body));
    const error = await client().trackSignup(fact).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(RefRefAPIError);
    expect(error).toMatchObject({ status: 200 });
    expect(String(error)).not.toContain("private-upstream-body");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("tries a call again after no response or a server error", async () => {
    const fetcher = stub(
      new TypeError("fetch failed"),
      json({}, 503),
      json(tracked),
    );
    await expect(client().trackSignup(fact)).resolves.toEqual(tracked);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(sentBody(fetcher, 2)).toEqual(sentBody(fetcher, 0));
  });

  it("surfaces a server error after three attempts so the backend can retry its stable fact", async () => {
    const fetcher = stub(json({}, 503), json({}, 503), json({}, 503));
    await expect(client().trackSignup(fact)).rejects.toThrow(
      new RefRefAPIError("RefRef /v1/track/events failed with status 503", 503),
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("does not try a refused call again, and gives its status and code", async () => {
    const fetcher = stub(
      json({ error: { code: "CONFLICT", message: "Conflict" } }, 409),
    );
    const error = await client()
      .trackSignup(fact)
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RefRefAPIError);
    expect(error).toMatchObject({ status: 409, code: "CONFLICT" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
