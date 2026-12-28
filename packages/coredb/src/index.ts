import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

/** The caller owns the client. Never reuse a pool from another (possibly closed) scope. */
export function createDb(database: string | postgres.Sql) {
  return drizzle(typeof database === "string" ? postgres(database) : database, { schema });
}

/** Drizzle wraps PostgreSQL errors. Respect the first matching cause and constraint. */
export function postgresCode(error: unknown, codes: readonly string[], constraint?: string) {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (!("code" in cause)) continue;
    const code = String(cause.code);
    if (codes.includes(code) && (constraint === undefined ||
        ("constraint_name" in cause && cause.constraint_name === constraint))) return code;
  }
}

export function hasPostgresCode(error: unknown, codes: readonly string[], constraint?: string) {
  return postgresCode(error, codes, constraint) !== undefined;
}

export type DBType = ReturnType<typeof createDb>;

// Export schema for direct imports
export * as schema from "./schema.js";
export { partnerInstalled, verifiedPerson } from "./person.js";
export * as partnerSchema from "./partner-schema.js";
export * as settlementSchema from "./settlement-schema.js";

export {
  consumeRequestLimit,
  pruneRequestLimits,
  type RequestLimitCount,
} from "./request-limit.js";
