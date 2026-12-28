import type { ParticipantRef } from "@refref/api-contracts/v1";
import { partnerInstalled, partnerSchema as partner, schema, verifiedPerson } from "@refref/coredb";
import type { PartnerGrant, PartnerKey } from "@refref/types";
import { and, eq, inArray } from "drizzle-orm";
import { participantByRef } from "../participants.js";
import { apiSource, fail, type Principal, type Transaction } from "../service.js";

/** Only for Core's ownership and environment checks. A partner grant is
 * never a workspace-wide API key, nor a substitute for checking its actions. */
export function partnerPrincipal({ id, grant: { projectId, workspaceId, environment } }: PartnerKey): Principal {
  return { kind: "api_key", id, workspaceId, environment, projectIds: [projectId] };
}

/** Both issuance and each operation require a current administrator of the
 * admitted Project. A key, token or session never supplies a membership. */
export async function partnerKeyMember(tx: Transaction, issuedBy: string, grant: PartnerGrant) {
  if (!(await partnerInstalled(tx))) return false;
  const { workspaceMember: member, project } = schema;
  const [actor] = await tx.select({ id: member.id }).from(member)
    .innerJoin(project, eq(project.workspaceId, member.workspaceId))
    .innerJoin(partner.projectPolicy, eq(partner.projectPolicy.projectId, project.id))
    .where(and(
      eq(member.workspaceId, grant.workspaceId), eq(member.userId, issuedBy),
      inArray(member.role, ["owner", "admin"]), eq(project.id, grant.projectId),
      eq(project.environment, grant.environment),
    )).for("share", { of: member });
  return !!actor && await verifiedPerson(tx, issuedBy);
}

export async function requireClassicKey(tx: Transaction, issuedBy: string, grant: PartnerGrant) {
  if (grant.programId !== null || grant.actions.length !== 1 || grant.actions[0] !== "classic" ||
    !await partnerKeyMember(tx, issuedBy, grant)) fail("forbidden", "Partner key not allowed.");
}

export async function purchaseDomain(tx: Transaction, projectId: string, participantId: string,
  engine: typeof partner.purchaseDomain.$inferSelect.engine) {
  const { purchaseScope: scope, purchaseDomain: domain } = partner;
  const [match] = await tx.select({ id: domain.id }).from(scope)
    .innerJoin(domain, and(eq(domain.projectId, scope.projectId), eq(domain.id, scope.domainId)))
    .where(and(eq(scope.projectId, projectId), eq(scope.participantId, participantId), eq(domain.engine, engine)));
  return match?.id;
}

/** Never let a project-wide classic key turn an arbitrary external ID into
 * evidence of a trusted tenant. Retired aliases are not tenant bindings. */
export async function requireTenantIdentity(tx: Transaction, projectId: string, participantId: string, externalId: string) {
  const i = partner.identity;
  const [binding] = await tx.select({ id: i.participantId }).from(i).where(and(
    eq(i.projectId, projectId), eq(i.participantId, participantId), eq(i.kind, "group"),
    eq(i.origin, "tenant"), eq(i.externalId, externalId),
  ));
  if (!binding) fail("conflict", "Unverified tenant.");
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
  return await purchaseDomain(tx, projectId, id, "native") !== undefined ? "mixed" : "denied";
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
