import type { FastifyRequest, FastifyServerOptions } from "fastify";

export const logLevels = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
] as const;
export type LogLevel = (typeof logLevels)[number];

interface LoggedCause {
  type: string;
  code?: string;
  status?: number;
  retryable?: boolean;
  issueCount?: number;
  cause?: LoggedCause;
}

const classes = [
  "object", "undefined", "string", "number", "bigint", "boolean", "symbol", "function", "unreadable",
  "Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError",
  "TimeoutError", "AbortError", "AggregateError", "ZodError", "DrizzleQueryError",
  "PostgresError", "FastifyError", "UpstreamError", "ReferralError", "validation_error",
];
const codes = [
  "ERR_INVALID_URL", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN",
  "EADDRINUSE", "ENOENT", "EACCES", "ENOTFOUND", "FST_ERR_VALIDATION",
  "authentication", "unavailable", "invalid", "not_found", "forbidden",
  "environment_mismatch", "conflict", "facts_conflict", "unknown_event_type", "rate_limited", "unavailable",
];

/** Never serialize an exception, even at trace. A stack includes its message;
 * driver detail, upstream metadata and validation paths can all contain input. */
export function logCause(value: unknown): LoggedCause {
  return classify(value, 3);
}

function classify(value: unknown, depth: number): LoggedCause {
  if (!value || typeof value !== "object") return { type: typeof value };
  try {
    const fields = value as Record<string, unknown>;
    const name = fields.name ?? fields.type;
    const constructor = value instanceof Error ? value.constructor.name : undefined;
    const type = constructor && constructor !== "Error" && classes.includes(constructor)
      ? constructor
      : typeof name === "string" && classes.includes(name)
        ? name
        : value instanceof Error ? "Error" : "object";
    const result: LoggedCause = { type };
    const code = fields.code;
    if (typeof code === "string" && (codes.includes(code) ||
      (type === "PostgresError" && /^[0-9A-Z]{5}$/.test(code)))) result.code = code;
    const status = fields.statusCode ?? fields.status;
    if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599)
      result.status = status;
    const retryable = fields.retryable;
    if (typeof retryable === "boolean") result.retryable = retryable;
    if (type === "ZodError") {
      const count = Array.isArray(fields.issues) ? fields.issues.length : fields.issueCount;
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= 0xffff_ffff)
        result.issueCount = count;
    }
    if (depth && fields.cause !== undefined) result.cause = classify(fields.cause, depth - 1);
    return result;
  } catch {
    // Getters on SDK errors and revoked proxies may throw during logging.
    return { type: "unreadable" };
  }
}

/** Only Fastify's registered route template, never the incoming URL. */
export function serializeRequest(request: FastifyRequest) {
  const route = request.routeOptions?.url;
  return route ? { method: request.method, route } : { method: request.method };
}

// Pino accepts a field map. Fastify's built-in `err` shape requires a raw
// message and stack; neither is part of the application logging contract.
const errorSerializers: Record<string, typeof logCause> = {
  err: logCause,
  cause: logCause,
  error: logCause,
};

export function loggerOptions(level: LogLevel) {
  return {
    level,
    serializers: {
      req: serializeRequest,
      ...errorSerializers,
    },
  } satisfies FastifyServerOptions["logger"];
}
