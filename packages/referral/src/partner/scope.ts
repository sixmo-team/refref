import type { ParticipantRef } from "@refref/api-contracts/v1";
import { partnerSchema as partner, type schema } from "@refref/coredb";
import { and, eq, sql } from "drizzle-orm";
import { participantByRef } from "../participants.js";
import { apiSource, fail, type Transaction } from "../service.js";

// A native-only installation has no partner schema. Don't cache absence across
// an upgrade or treat a failed query/partial installation as native-only.
export async function partnerInstalled(tx: Transaction): Promise<boolean> {
  const [schema] = await tx.execute<{ guarded: boolean }>(sql`
    SELECT EXISTS (SELECT FROM pg_catalog.pg_proc f
      WHERE f.pronamespace=n.oid AND f.proname='guard_native') AS guarded
    FROM pg_catalog.pg_namespace n WHERE n.nspname='partner'`);
  if (schema && !schema.guarded) throw new Error("Incomplete partner migration.");
  return schema !== undefined;
}

/** Within a transaction already authorized for this exact Project. A matching
 * native Program ID never grants access to a partner Program. */
export async function requirePartnerScope(
  tx: Transaction,
  projectId: string,
  programId: string,
): Promise<void> {
  if (await partnerInstalled(tx)) {
    const [program] = await tx
      .select({ id: partner.program.id })
      .from(partner.program)
      .innerJoin(
        partner.projectPolicy,
        eq(partner.projectPolicy.projectId, partner.program.projectId),
      )
      .where(and(eq(partner.program.projectId, projectId), eq(partner.program.id, programId)));
    if (program) return;
  }
  fail("not_found", "Partner program not found.");
}

/** A mixed buyer must be in the approved native population, including when
 * addressed by a retired external ID. Adjustments have a resource, no buyer. */
export async function nativePurchaseScope(
  tx: Transaction,
  projectId: string,
  buyer: ParticipantRef | string | undefined,
): Promise<"native" | "mixed" | "denied"> {
  if (!(await partnerInstalled(tx))) return "native";
  const [policy] = await tx
    .select({ ingress: partner.projectPolicy.ingress })
    .from(partner.projectPolicy)
    .where(eq(partner.projectPolicy.projectId, projectId));
  if (!policy) return "native";
  if (policy.ingress !== "mixed") return "denied";
  if (buyer === undefined) return "mixed";
  const id = typeof buyer === "string" ? buyer : (await participantByRef(tx, projectId, buyer))?.id;
  if (!id) return "denied";
  const { purchaseScope: scope, purchaseDomain: domain } = partner;
  const [match] = await tx
    .select({ id: domain.id })
    .from(scope)
    .innerJoin(domain, and(eq(domain.projectId, scope.projectId), eq(domain.id, scope.domainId)))
    .where(and(eq(scope.projectId, projectId), eq(scope.participantId, id), eq(domain.engine, "native")));
  return match ? "mixed" : "denied";
}

/** Read-only admission before participant creation. The insert triggers, not
 * this preflight, arbitrate concurrent writers after the participant locks. */
export async function nativeFinancialSource(
  tx: Transaction,
  projectId: string,
  buyer: ParticipantRef | undefined,
  resource?: Pick<typeof schema.purchase.$inferSelect, "resourceType" | "externalResourceId">,
) {
  const scope = await nativePurchaseScope(tx, projectId, buyer);
  if (scope === "denied") fail("forbidden", "Native purchase intake is not allowed in this scope.");
  const source = await apiSource(tx, projectId);
  if (scope === "mixed" && resource) {
    const owner = partner.resourceOwner;
    const [held] = await tx
      .select({ engine: owner.engine })
      .from(owner)
      .where(and(
        eq(owner.projectId, projectId),
        eq(owner.sourceNamespaceId, source.id),
        eq(owner.resourceType, resource.resourceType),
        eq(owner.externalResourceId, resource.externalResourceId),
      ));
    if (held?.engine === "partner") fail("conflict", "Purchase resource already assigned.");
  }
  return source;
}
