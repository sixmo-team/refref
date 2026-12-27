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
      { ...request, scope: { workspaceId, projectId } }) as Promise<ConsoleResponse<Operation>>;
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
  const fields = z.encode(contract.request as z.ZodType, input) as Record<string, unknown>;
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
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  const response = await send(url, {
    method, signal, credentials: "include", redirect: "error", cache: "no-store",
    headers: {
      ...(method !== "GET" && { "content-type": "application/json" }),
      ...(expectedUserId && { "X-RefRef-User": expectedUserId }),
    },
    ...(method !== "GET" && { body: JSON.stringify(fields) }),
  });
  if (!response.ok) throw await errorOf(response);
  const body: unknown = await response.json();
  signal?.throwIfAborted();
  return contract.response.parse(body) as z.output<C["response"]>;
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
