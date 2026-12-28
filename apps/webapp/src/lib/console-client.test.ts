import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  consoleRoutes,
  type ConsoleOperation,
  type ConsoleRequest,
} from "@refref/api-contracts/apps/v1";
import { appsRequest, ConsoleError, createConsoleClient } from "./console-client";

const core = "https://core.example.test";
const at = "2026-09-28T10:11:12.345Z";
const project = {
  id: "prj_acme",
  workspaceId: "ws_a",
  environment: "live",
  liveProjectId: null,
  name: "Project A",
  slug: "acme",
  logo: null,
  logoDark: null,
  icon: null,
  brandColor: null,
  url: "https://a.example.test",
  playPackageName: null,
  appStoreId: null,
  androidRedirect: false,
  iosInterstitial: false,
  metadata: null,
  qualifyingEventTypes: ["signup", "purchase"],
  createdAt: at,
  updatedAt: at,
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const refusal = (status: number, code: string, message: string) =>
  json(status, { error: { code, message } });

const fetch = vi.fn<typeof globalThis.fetch>();
const send = createConsoleClient({ baseURL: core, fetch });
/** A request of a page of Workspace `ws_a`. */
const client = <Operation extends ConsoleOperation>(
  operation: Operation,
  input: ConsoleRequest<Operation>,
  projectId?: string,
) => send("ws_a", operation, input, projectId);
/** The URL and options of each request. */
const requests = () =>
  fetch.mock.calls.map(([url, init]) => ({
    url: url instanceof Request ? url.url : url.toString(),
    method: init?.method,
    credentials: init?.credentials,
    body: init?.body,
  }));

beforeEach(() => {
  fetch.mockReset();
});

describe("Console client", () => {
  it("sends a GET request with its fields in the query string and the session cookie", async () => {
    fetch.mockResolvedValueOnce(json(200, []));
    await client("referrers.getAll", { offset: 50 }, "prj_acme");
    expect(requests()).toEqual([
      {
        url: `${core}/apps/v1/workspaces/ws_a/projects/prj_acme/referrers?offset=50`,
        method: "GET",
        credentials: "include",
        body: undefined,
      },
    ]);
  });

  it("sends no query parameter for an optional field without a value", async () => {
    fetch.mockResolvedValueOnce(json(200, []));
    await client(
      "participants.getAll",
      { offset: 0, kind: undefined },
      "prj_acme",
    );
    expect(requests()[0]?.url).toBe(
      `${core}/apps/v1/workspaces/ws_a/projects/prj_acme/participants?offset=0`,
    );
  });

  it("puts path fields in the path and sends the others as a JSON body", async () => {
    fetch.mockResolvedValueOnce(
      json(200, { ...project, url: "https://b.example.test" }),
    );
    await client(
      "project.update",
      { url: "https://b.example.test" },
      "prj_acme",
    );
    fetch.mockResolvedValueOnce(json(200, { ruleId: "rule/1", name: "New" }));
    await client(
      "benefitRules.rename",
      { ruleId: "rule/1", name: "New" },
      "prj_acme",
    );
    expect(requests()).toEqual([
      {
        url: `${core}/apps/v1/workspaces/ws_a/projects/prj_acme`,
        method: "PATCH",
        credentials: "include",
        body: JSON.stringify({ url: "https://b.example.test" }),
      },
      {
        url: `${core}/apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules/rule%2F1/name`,
        method: "PUT",
        credentials: "include",
        body: JSON.stringify({ name: "New" }),
      },
    ]);
    expect(fetch.mock.calls[0]?.[1]?.headers).toEqual({
      "content-type": "application/json",
    });
  });

  it("sends a Workspace operation without a Project", async () => {
    fetch.mockResolvedValueOnce(json(200, []));
    await client("project.getAll", {});
    expect(requests()[0]?.url).toBe(`${core}/apps/v1/workspaces/ws_a/projects`);
  });

  it("refuses a Project operation without the Project ID", async () => {
    await expect(client("project.get", {})).rejects.toThrow(
      "project.get needs the path parameter projectId",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("validates the request before sending it after loading its contract", async () => {
    await expect(
      client("benefitRules.rename", { ruleId: "rule-a", name: "" }, "prj_acme"),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("parses the response with the contract: dates and bigints", async () => {
    fetch.mockResolvedValueOnce(
      json(200, { ...project, counterpartId: "prj_acme_sandbox", extra: true }),
    );
    const result = await client("project.get", {}, "prj_acme");
    expect(result.createdAt).toEqual(new Date(at));
    expect(result).not.toHaveProperty("extra");

    fetch.mockResolvedValueOnce(
      json(200, [
        {
          id: "purchase-a",
          projectId: "project-a",
          eventId: "event-a",
          eventType: "purchase",
          participantId: "participant-a",
          resourceType: "order",
          externalResourceId: "order-a",
          subscriptionId: null,
          paidAt: at,
          currency: "USD",
          currencyExponent: 2,
          paidAmountMinor: "9223372036854775807",
          taxMinor: "0",
          commissionableAmountMinor: "1999",
          createdAt: at,
          updatedAt: at,
        },
      ]),
    );
    const [purchase] = await client(
      "events.purchases",
      { offset: 0 },
      "prj_acme",
    );
    expect(purchase?.paidAmountMinor).toBe(9223372036854775807n);
    expect(purchase?.paidAt).toEqual(new Date(at));
  });

  it("refuses a response that the contract does not describe", async () => {
    fetch.mockResolvedValueOnce(json(200, { ...project, slug: 7 }));
    await expect(client("project.get", {}, "prj_acme")).rejects.toThrow();
  });

  it("turns the error envelope into a ConsoleError, with its request id", async () => {
    fetch.mockResolvedValueOnce(
      json(404, {
        error: {
          code: "NOT_FOUND",
          message: "Project not found.",
          requestId: "req_a",
        },
      }),
    );
    const error = await client("project.get", {}, "foreign").catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ConsoleError);
    expect(error).toMatchObject({
      status: 404,
      code: "NOT_FOUND",
      message: "Project not found.",
      requestId: "req_a",
    });
  });

  it("keeps the field issues of a refusal", async () => {
    fetch.mockResolvedValueOnce(
      json(409, {
        error: {
          code: "CONFLICT",
          message: "This address is taken. Choose another one.",
          details: [{ path: "slug", message: "This address is taken." }],
        },
      }),
    );
    await expect(client("project.get", {}, "prj_acme")).rejects.toMatchObject({
      code: "CONFLICT",
      details: [{ path: "slug", message: "This address is taken." }],
    });
  });

  it("turns another body, or a code outside /apps/v1, into a server failure", async () => {
    fetch.mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }));
    await expect(client("project.getAll", {})).rejects.toMatchObject({
      status: 502,
      code: "INTERNAL_SERVER_ERROR",
    });
    fetch.mockResolvedValueOnce(
      refusal(422, "UNKNOWN_EVENT_TYPE", "Unknown event type."),
    );
    await expect(client("project.getAll", {})).rejects.toMatchObject({
      status: 422,
      code: "INTERNAL_SERVER_ERROR",
      message: "The request failed with status 422.",
    });
  });

  it("sends a role error once, as a ConsoleError", async () => {
    fetch.mockResolvedValueOnce(
      refusal(403, "FORBIDDEN", "Workspace owner or admin required."),
    );
    await expect(
      client("projectSecrets.get", {}, "prj_acme"),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("puts the Workspace of the page in the path", async () => {
    fetch.mockResolvedValueOnce(json(200, []));
    await send("workspace/b", "project.getAll", {});
    fetch.mockResolvedValueOnce(json(200, []));
    await send("ws_c", "referrers.getAll", { offset: 0 }, "prj_acme");
    expect(requests().map(({ url }) => url)).toEqual([
      `${core}/apps/v1/workspaces/workspace%2Fb/projects`,
      `${core}/apps/v1/workspaces/ws_c/projects/prj_acme/referrers?offset=0`,
    ]);
  });

  it("sends a Workspace not-found refusal as a ConsoleError, without a retry", async () => {
    fetch.mockResolvedValueOnce(
      refusal(404, "NOT_FOUND", "Workspace not found."),
    );
    await expect(client("project.getAll", {})).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
      message: "Workspace not found.",
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps portal session expectations, codecs and scope outside the Console path", async () => {
    const { portalContracts, portalRoutes } = await import("@refref/api-contracts/apps/v1");
    const signal = new AbortController().signal;
    fetch.mockResolvedValueOnce(json(200, [{
      codeId: "code1", programId: "program1", programName: "Cash", code: "ab123", isActive: true,
      metrics: [{ mode: "frozen", currency: "RUB", paidPurchases: 2, paidAmountMinor: "9223372036854775809", approvedMinor: "0",
        adjustedPaidMinor: "-1", netPaidMinor: "9223372036854775808", adjustedMinor: "0", netMinor: "0",
        pendingMinor: "0", rejectedMinor: "0", disbursedMinor: "0" }],
    }]));
    const result = await appsRequest({ baseURL: core, fetch }, "codeStats", portalRoutes.codeStats,
      portalContracts.codeStats, { projectId: "p1", from: new Date(at), to: new Date("2026-10-01") },
      { signal, expectedUserId: "viewer-a" });
    expect(result[0]?.metrics[0]?.paidAmountMinor).toBe(9223372036854775809n);
    expect(result[0]?.metrics[0]?.netPaidMinor).toBe(9223372036854775808n);
    expect(requests()[0]?.url).toBe(`${core}/apps/v1/partner/projects/p1/code-stats?from=${encodeURIComponent(at)}&to=2026-10-01T00%3A00%3A00.000Z`);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ signal, credentials: "include", redirect: "error",
      cache: "no-store", headers: { "X-RefRef-User": "viewer-a" } });
    fetch.mockResolvedValueOnce(refusal(403, "FORBIDDEN", "Session has changed."));
    await expect(appsRequest({ baseURL: core, fetch }, "join", portalRoutes.join, portalContracts.join,
      { programId: "program1", code: "abc123", acceptRules: true, termsId: "t1" }, { expectedUserId: "viewer-a" }))
      .rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(requests()[1]?.url).toBe(`${core}/apps/v1/partner/programs/program1/join`);
    expect(fetch.mock.calls[1]?.[1]?.headers).toEqual({ "content-type": "application/json", "X-RefRef-User": "viewer-a" });
    expect(JSON.parse(requests()[1]?.body as string)).toEqual({ termsId: "t1", code: "abc123", acceptRules: true });
  });

  it("does not navigate a dot path segment or transmit a cancelled request", async () => {
    await expect(client("program.getById", { id: ".." }, "project")).rejects.toThrow();
    await expect(client("project.get", {}, ".")).rejects.toThrow();
    const { portalContracts, portalRoutes } = await import("@refref/api-contracts/apps/v1");
    const controller = new AbortController();
    controller.abort();
    await expect(appsRequest({ baseURL: core, fetch }, "memberships", portalRoutes.memberships,
      portalContracts.memberships, {}, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("names the Workspace in the path of every operation", () => {
    const outside = Object.entries(consoleRoutes).filter(
      ([, { path }]) => !path.startsWith("/workspaces/:workspaceId/"),
    );
    expect(outside).toEqual([]);
  });
});

it("a stalled Console operation times out without cancelling its owner or silently resubmitting", async () => {
  const owner = new AbortController();
  const timeout = new AbortController();
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  try {
    fetch.mockImplementationOnce(async (_, options) => {
      timeout.abort(new DOMException("Timed out", "TimeoutError"));
      options?.signal?.throwIfAborted();
      return json(200, []);
    });
    await expect(send("ws_a", "referrers.getAll", { offset: 0 }, "prj_acme", { signal: owner.signal }))
      .rejects.toMatchObject({ name: "TimeoutError" });
    expect(owner.signal.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    deadline.mockRestore();
  }
});

it("without AbortSignal.any a late body cannot replace the view after cancellation", async () => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;
  const owner = new AbortController();
  try {
    Reflect.deleteProperty(AbortSignal, "any");
    fetch.mockImplementationOnce(async (_, options) => {
      owner.abort();
      expect(options?.signal?.aborted).toBe(true);
      return json(200, []);
    });
    await expect(send("ws_a", "referrers.getAll", { offset: 0 }, "prj_acme", { signal: owner.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
  } finally {
    Object.defineProperty(AbortSignal, "any", any);
  }
});
