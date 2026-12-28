import { hasPostgresCode, type DBType } from "@refref/coredb";
import type { Transaction } from "./service.js";

/** PostgreSQL ended the transaction to break a deadlock or a serialization conflict. */
export const isRetryable = (error: unknown) =>
  hasPostgresCode(error, ["40P01", "40001"]);

/** How often a transaction runs again after a deadlock or a serialization conflict. */
const transactionRetries = 3;

/**
 * Runs `work` in one transaction. PostgreSQL rolls back the whole transaction
 * of a deadlock victim, so `work` runs again from the start, up to three more
 * times, after a short random wait.
 */
export async function runTransaction<A>(
  db: DBType,
  work: (tx: Transaction) => Promise<A>,
  options?: Parameters<DBType["transaction"]>[1],
) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.transaction(work, options);
    } catch (error) {
      if (attempt >= transactionRetries || !isRetryable(error)) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, 10 + Math.random() * 40 * 2 ** attempt),
      );
    }
  }
}
