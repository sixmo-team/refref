import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { DrizzleQueryError } from "drizzle-orm";
import { z } from "zod";
import { errorServerOptions, errorsPlugin, loggerOptions } from "@refref/utils";

// Raw errors must stay private even if a consumer uses its own log stream.
const logLine = z.object({
  level: z.number(),
  msg: z.string(),
  err: z.object({ type: z.string() }).loose(),
});

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
});

async function logOf(failure?: () => never) {
  const lines: string[] = [];
  app = Fastify({
    ...errorServerOptions,
    logger: { ...loggerOptions("trace"), stream: { write: (line) => lines.push(line) } },
  });
  await app.register(errorsPlugin);
  if (failure) app.get("/fail/:key", failure);
  app.post(
    "/body",
    { schema: { body: { type: "object", required: ["name"] } } },
    () => ({ ok: true }),
  );
  const headers = {
    cookie: "sid=canary-cookie",
    authorization: "Bearer canary-header",
    "request-id": "canary-request-id",
  };
  const missing = await app.inject({
    method: "GET", url: "/canary-unknown?token=canary-query", headers,
  });
  expect(missing.statusCode).toBe(404);
  const response = await app.inject(
    failure
      ? { method: "GET", url: "/fail/canary-path?token=canary-query", headers }
      : { method: "POST", url: "/body", headers, payload: { value: "canary-body" } },
  );
  const entries = lines.map((text) => JSON.parse(text) as unknown);
  const line = entries.find((entry) => logLine.safeParse(entry).success);
  const text = lines.join("");
  expect(text).not.toMatch(/canary-|token=|whsec_|private@example\.test/);
  return { line: logLine.parse(line), text, entries, response };
}

describe("error log", () => {
  it("keeps a safe validation count when the error hook and Pino both sanitize", async () => {
    const { line, text } = await logOf(() => {
      throw Object.assign(new Error("private message"), {
        name: "ZodError", issues: [{ path: ["email"], input: "private@example.test" }],
      });
    });
    expect(line.err).toEqual({ type: "ZodError", issueCount: 1 });
    expect(text).not.toMatch(/private message|private@example|email/);
  });
  it("keeps the class without a message, payload or stack", async () => {
    const { line, text } = await logOf(() => {
      throw new RangeError("private@example.test", { cause: "canary-cause" });
    });
    expect(line).toMatchObject({
      level: 50,
      msg: "Request failed",
      err: { type: "RangeError", cause: { type: "string" } },
    });
    expect(text).not.toMatch(/canary-|private@example|error-log.test/);
  });

  it("logs no SQL text or parameters of a database error or its cause", async () => {
    const cause = Object.assign(
      new Error(
        'duplicate key value violates unique constraint "participant_external_unique"',
      ),
      {
        code: "23505",
        constraint_name: "participant_external_unique",
        // As postgres.js gives them in its debug mode.
        query: 'update "participant" set "external_id" = $1',
        parameters: ["ext_secret_42"],
      },
    );
    const { line, text } = await logOf(() => {
      throw new DrizzleQueryError(
        'update "participant" set "external_id" = $1 where "id" = $2',
        ["ext_secret_42", "ptc_1"],
        cause,
      );
    });
    expect(line.err).toMatchObject({ type: "DrizzleQueryError" });
    for (const secret of ["ext_secret_42", "external_id", "set ", "participant_external_unique", "stack"])
      expect(text).not.toContain(secret);
    expect(line.err).not.toHaveProperty("query");
    expect(line.err).not.toHaveProperty("params");
  });

  it("logs only the route template and safe diagnostics of a nested connection error", async () => {
    const { line, entries, response } = await logOf(() => {
      try {
        new URL("https://canary-host:99999/?token=canary-url");
      } catch (cause) {
        throw new Error("whsec_canary-upstream", { cause });
      }
      throw new Error("Expected an invalid URL");
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toMatch(/canary-|token=|whsec_/);
    expect(entries).toContainEqual(
      expect.objectContaining({ req: { method: "GET", route: "/fail/:key" } }),
    );
    expect(line.err).toEqual({
      type: "Error", cause: { type: "TypeError", code: "ERR_INVALID_URL" },
    });
  });

  it("logs a refused request under err at the info level", async () => {
    const { line, response } = await logOf();
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(line).toMatchObject({
      level: 30,
      msg: "Request refused",
      err: { code: "FST_ERR_VALIDATION", status: 400 },
    });
  });
});
