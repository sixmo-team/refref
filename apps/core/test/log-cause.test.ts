import { describe, expect, it } from "vitest";
import { z } from "zod";
import { logCause, loggerOptions } from "@refref/utils";

describe("safe cause diagnostics", () => {
  it("keeps classification and retry metadata but no raw strings", () => {
    const error = Object.assign(new Error("canary-secret"), {
      name: "UpstreamError",
      retryable: true,
      code: "unavailable",
      statusCode: 503,
      input: "private@example.test",
    });
    expect(logCause(error)).toEqual({
      type: "UpstreamError",
      retryable: true,
      code: "unavailable",
      status: 503,
    });
    expect(logCause("Error: lock\n    at processRewardBatch (/sensitive/queue.js:1:1)")).toEqual({type: "string"});
    expect(logCause(undefined)).toEqual({ type: "undefined" });
  });

  it("bounds nested SQL diagnostics independently of the size of a Drizzle failure", () => {
    const database = Object.assign(new Error("Key (email)=(a@b.co)"), {
      name: "PostgresError",
      code: "23505",
    });
    const failure = new Error(`Failed query: ${"secret".repeat(10000)}\nparams: x`, { cause: database });
    expect(logCause(failure)).toEqual({ type: "Error", cause: { type: "PostgresError", code: "23505" } });
    database.cause = failure;
    expect(logCause(failure).cause?.cause?.cause?.cause).toBeUndefined();
  });

  it("does not log field names, messages or inputs of validation errors", () => {
    const parsed = z.object({ privateKey: z.number() }).safeParse({ privateKey: "sensitive" });
    expect(logCause(parsed.error)).toEqual({ type: "ZodError", issueCount: 1 });
  });

  it.each(["canary-token", "whsec_sensitive", "name@example.test", "canary-uuid"])('drops arbitrary error fields including %s', (value) => {
    const error = { name: value, code: value, status: 10000, detail: value, stack: value };
    expect(logCause(error)).toEqual({ type: "object" });
  });

  it("reports unreadable objects without invoking serialization hooks", () => {
    const value = new Proxy({}, { get: () => { throw new Error("not public"); } });
    expect(logCause(value)).toEqual({ type: "unreadable" });
  });

  it("keeps debug and trace diagnostics independent of the stack, credentials and record identifiers", () => {
    const message = [
      "Authorization: Bearer abc.def-ghi", "Cookie: session=private", "password=hunter2",
      "https://user:pw@example.test/?token=secret", "private@example.test", "usr_PxR7a1b2c3d4e5",
      "0b2c3e9a-8f7d-4c6b-9a5e-1d2f3a4b5c6d", "x".repeat(10_000),
    ].join("\n");
    const error = Object.assign(new Error(message, { cause: new TypeError(message) }), {
      name: "UpstreamError", retryable: false, code: "authentication",
    });
    for (const level of ["debug", "trace"] as const) {
      const { serializers } = loggerOptions(level);
      for (const key of ["err", "cause", "error"] as const) {
        expect(Reflect.get(serializers, key)(error)).toEqual({
          type: "UpstreamError", retryable: false, code: "authentication", cause: { type: "TypeError" },
        });
      }
    }
    expect(logCause({ name: "validation_error", message, statusCode: 422 })).toEqual({ type: "validation_error", status: 422 });
  });
});
