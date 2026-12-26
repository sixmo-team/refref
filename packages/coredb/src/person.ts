import { eq, sql } from "drizzle-orm";
import type { DBType } from "./index.js";
import { user } from "./schema.js";
import { accountState } from "./partner-schema.js";

// A native-only installation has no partner schema. Don't cache absence across
// an upgrade or treat a failed query/partial installation as native-only.
export async function partnerInstalled(tx: Pick<DBType, "execute">): Promise<boolean> {
  const [schema] = await tx.execute<{ guarded: boolean }>(sql`
    SELECT EXISTS (SELECT FROM pg_catalog.pg_proc f
      WHERE f.pronamespace=n.oid AND f.proname='guard_native') AS guarded
    FROM pg_catalog.pg_namespace n WHERE n.nspname='partner'`);
  if (schema && !schema.guarded) throw new Error("Incomplete partner migration.");
  return schema !== undefined;
}

/** Cookie claims do not reflect a ban, service conversion or loss of verification. */
export async function verifiedPerson(db: Pick<DBType, "select" | "execute">, userId: string): Promise<boolean> {
  if (!userId.trim()) return false;
  if (!(await partnerInstalled(db))) {
    const [row] = await db.select({ verified: user.emailVerified }).from(user).where(eq(user.id, userId));
    return row?.verified === true;
  }
  const [row] = await db.select({ verified: user.emailVerified, banned: accountState.banned, service: accountState.service })
    .from(user).leftJoin(accountState, eq(accountState.userId, user.id)).where(eq(user.id, userId));
  // An elapsed ban is not a recorded lift. A normal person need not have an account_state row.
  return row?.verified === true && !row.banned && !row.service;
}
