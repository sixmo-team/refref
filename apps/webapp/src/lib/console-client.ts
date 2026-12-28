import { z } from "zod";
import type {
  AppsV1Contract,
  ConsoleRoute,
  AppsV1ErrorCode,
  ConsoleOperation,
  ConsoleRequest,
  ConsoleResponse,
} from "@refref/api-contracts/apps/v1";

/**
 * A refusal of core, from the `/apps/v1` error body
 * `{ error: { code, message, details?, requestId? } }`.
 */
export class ConsoleError extends Error {
  constructor(
    readonly status: number,
    readonly code: AppsV1ErrorCode,
    message: string,
    /** The request id of core. A problem report gives it. */
    readonly requestId?: string,
    /** The field issues: `path` names the field, such as `slug`. */
    readonly details: { path: string; message: string }[] = [],
  ) {
    super(message);
    this.name = "ConsoleError";
  }
}

/** A missing or inaccessible resource revokes the previous private result. */
export function isAccessRefusal(error: unknown) {
  return error instanceof ConsoleError && [401, 403, 404].includes(error.status);
}

export interface ConsoleClientOptions {
  /** The origin of core. */
  baseURL: string;
  fetch?: typeof fetch;
}

export type ConsoleClient = <Operation extends ConsoleOperation>(
  workspaceId: string,
  operation: Operation,
  input: ConsoleRequest<Operation>,
  projectId?: string,
  request?: { signal?: AbortSignal; expectedUserId?: string },
) => Promise<ConsoleResponse<Operation>>;

/**
 * A typed client of the Console REST API of core. It encodes
 * the request with the operation's contract, sends it with
 * the session cookie of core, and parses the response with the contract. A
 * refusal becomes a `ConsoleError`. `workspaceId` is the Workspace of
 * the calling page; every route names it in its path, so a
 * request never acts in a Workspace that the page does not show.
 */
export function createConsoleClient(options: ConsoleClientOptions): ConsoleClient {
  return async function consoleClient<Operation extends ConsoleOperation>(
    workspaceId: string, operation: Operation, input: ConsoleRequest<Operation>, projectId?: string,
    request?: { signal?: AbortSignal; expectedUserId?: string },
  ) {
    const { consoleContracts, consoleRoutes } = await import("@refref/api-contracts/apps/v1");
    return appsRequest(options, operation, consoleRoutes[operation], consoleContracts[operation], input,
      { ...request, scope: { workspaceId, projectId } });
  };
}

/** A Portal has no implicit project, workspace or active organization. */
export async function appsRequest<C extends AppsV1Contract>(
  { baseURL, fetch: send = globalThis.fetch }: ConsoleClientOptions,
  operation: string, { method, path }: ConsoleRoute, contract: C, input: z.output<C["request"]>,
  { scope, signal, expectedUserId }: {
    scope?: { workspaceId: string; projectId?: string }; signal?: AbortSignal; expectedUserId?: string;
  } = {},
): Promise<z.output<C["response"]>> {
  const { appsV1Prefix, pathParams } = await import("@refref/api-contracts/apps/v1");
  signal?.throwIfAborted();
  const fields: Record<string, unknown> = z.encode(contract.request, input);
  let route = path;
  for (const name of pathParams(path)) {
    const value = scope && (name === "workspaceId" || name === "projectId") ? scope[name] : fields[name];
    delete fields[name];
    if (typeof value !== "string" || !value || value === "." || value === "..")
      throw new Error(`${operation} needs the path parameter ${name}`);
    route = route.replace(`:${name}`, encodeURIComponent(value));
  }
  const url = new URL(`${appsV1Prefix}${route}`, baseURL);
  if (method === "GET") for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (value === null || typeof value === "string" || typeof value === "number" ||
        typeof value === "boolean" || typeof value === "bigint") {
      url.searchParams.set(name, String(value));
    } else {
      throw new Error(`${operation} needs a scalar query parameter ${name}`);
    }
  }
  // Bound a stalled connection (including its body) beyond the gateway's 30s read timeout.
  const deadline = AbortSignal.timeout(60_000);
  const request = async (active: AbortSignal) => {
    const response = await send(url, {
      method, signal: active, credentials: "include", redirect: "error", cache: "no-store",
      headers: {
        ...(method !== "GET" && { "content-type": "application/json" }),
        ...(expectedUserId && { "X-RefRef-User": expectedUserId }),
      },
      ...(method !== "GET" && { body: JSON.stringify(fields) }),
    });
    if (!response.ok) throw await errorOf(response);
    const body: unknown = await response.json();
    active.throwIfAborted();
    return z.parse<C["response"]>(contract.response, body);
  };
  if (!signal) return request(deadline);
  if (typeof AbortSignal.any === "function") return request(AbortSignal.any([signal, deadline]));

  // Safari <17.4 and Chromium <116 have timeout(), but cannot combine two signals.
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason ?? deadline.reason);
  signal.addEventListener("abort", cancel);
  deadline.addEventListener("abort", cancel);
  try {
    return await request(controller.signal);
  } finally {
    signal.removeEventListener("abort", cancel);
    deadline.removeEventListener("abort", cancel);
  }
}

/**
 * The `ConsoleError` of a refused response. A body that is not the
 * `/apps/v1` error body, or that has another code, is a server failure.
 */
async function errorOf(response: Response) {
  const { appsV1ErrorSchema } = await import("@refref/api-contracts/apps/v1");
  const body: unknown = await response.json().catch(() => undefined);
  const envelope = appsV1ErrorSchema.safeParse(body);
  if (!envelope.success)
    return new ConsoleError(
      response.status,
      "INTERNAL_SERVER_ERROR",
      `The request failed with status ${response.status}.`,
    );
  const { code, message, requestId, details } = envelope.data.error;
  return new ConsoleError(response.status, code, message, requestId, details);
}
