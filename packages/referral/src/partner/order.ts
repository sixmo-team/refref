import { partnerSchema as p } from "@refref/coredb";
import { and, eq, sql } from "drizzle-orm";
import { apiSource, fail, type Transaction } from "../service.js";

export async function lockResource(tx: Transaction, projectId: string, sourceNamespaceId: string,
  resourceType: "order" | "invoice", id: string) {
  const key = JSON.stringify([`partner.${resourceType}`, projectId, sourceNamespaceId, id]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** R4, after the participant locks. All partner checkout modes use api/default.
 * The common resource PK also arbitrates a racing native purchase/adjustment. */
export async function lockOrder(tx: Transaction, projectId: string, orderId: string) {
  const { id: sourceNamespaceId } = await apiSource(tx, projectId);
  await lockResource(tx, projectId, sourceNamespaceId, "order", orderId);
  const { resourceOwner: o, purchase: b, event: e } = p;
  const [held] = await tx.select({ purchase: b, event: e }).from(o)
    .leftJoin(b, and(eq(o.engine, "partner"), eq(b.projectId, o.projectId), eq(b.id, o.purchaseId),
      eq(b.sourceNamespaceId, o.sourceNamespaceId), eq(b.resourceType, o.resourceType), eq(b.externalResourceId, o.externalResourceId)))
    .leftJoin(e, and(eq(e.projectId, b.projectId), eq(e.id, b.eventId)))
    .where(and(eq(o.projectId, projectId), eq(o.sourceNamespaceId, sourceNamespaceId),
      eq(o.resourceType, "order"), eq(o.externalResourceId, orderId)));
  if (!held) return { sourceNamespaceId, previous: null };
  if (!held.purchase || !held.event) fail("conflict", "Order already assigned to a different source.");
  return { sourceNamespaceId, previous: { purchase: held.purchase, event: held.event } };
}
