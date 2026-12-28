import { z } from "zod";
import { originSchema } from "./auth-config";

/** The same defaults and validation apply to all three Fastify services. */
export function serverEnvFields(port: number) {
  return {
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(port),
    HOST: z.string().default("0.0.0.0"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    // postgres.js also accepts multi-host and Unix-socket URLs.
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, "Expected a postgres:// or postgresql:// URL"),
    PARTNER_ORIGIN: originSchema.optional(),
  };
}

/** Empty values use defaults. Report every invalid name, never the received value. */
export function parseServerEnv<T>(name: string, source: Record<string, string | undefined>, schema: z.ZodType<T>): T {
  const values = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ""));
  const result = schema.safeParse(values);
  if (result.success) return result.data;
  const problems = result.error.issues.map(({ path, message }) => {
    const key = String(path[0]);
    return values[key] === undefined ? `- ${key} is missing` : `- ${key} is invalid: ${message}`;
  });
  throw new Error([`Invalid ${name}:`, ...problems].join("\n"));
}
