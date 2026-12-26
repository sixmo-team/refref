import { describe, expect, it } from "vitest";
import { z } from "zod";
import { logCause } from "@refref/utils";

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
});
