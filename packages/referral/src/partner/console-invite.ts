import { randomUUID } from "node:crypto";
import { consoleContracts, type ConsoleResponse } from "@refref/api-contracts/apps/v1";
import type { Database } from "@refref/coredb/effect";
import { partnerInstalled, partnerSchema as p, schema, settlementSchema } from "@refref/coredb";
import { workspaceRoles } from "@refref/types";
import { and, eq, inArray, ne, notExists, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { ensureParticipants, lockExternalIds, participantByRef } from "../participants.js";
import { fail, ReferralError, workspaceOperation, type Principal, type Transaction } from "../service.js";
import { finishClassic } from "./commission.js";
import { legacyWidget } from "./embed.js";
import { requirePerson } from "./membership.js";

export interface ConsoleInviteConfig {
  projectId: string;
  programId: string;
  partnerOrigin: string;
}

// A project secret is generated even for an unused project. Reject actual client
// integrations, including a workspace key that grants access to *future* projects.
async function operatorWorkspace(tx: Transaction, projectId: string) {
  const { project, apikey, webhookEndpoint } = schema;
  const [scope] = await tx.select({ workspaceId: project.workspaceId }).from(project)
    .innerJoin(p.projectPolicy, eq(p.projectPolicy.projectId, project.id))
    .where(and(eq(project.id, projectId), eq(project.environment, "live"),
      eq(p.projectPolicy.ingress, "partner"), eq(p.projectPolicy.customerKind, "individual"),
      ...[schema.program, schema.purchase, schema.subscription, p.purchase, p.purchaseDomain, p.landingGrant, p.offerAdmission,
        settlementSchema.adjustmentAdmission].map(table =>
        notExists(tx.select({ id: table.projectId }).from(table).where(eq(table.projectId, projectId)))),
      notExists(tx.select({ id: p.identity.participantId }).from(p.identity).where(and(
        eq(p.identity.projectId, projectId), inArray(p.identity.origin, ["tenant", "classic"])))),
      notExists(tx.select({ id: p.program.id }).from(p.program).where(and(eq(p.program.projectId, projectId),
        or(ne(p.program.mode, "classic"), eq(p.program.serverTracking, true))))),
      notExists(tx.select({ id: webhookEndpoint.id }).from(webhookEndpoint)
        .where(and(eq(webhookEndpoint.projectId, projectId), eq(webhookEndpoint.enabled, true)))),
      notExists(tx.select({ id: apikey.id }).from(apikey).where(and(eq(apikey.referenceId, project.workspaceId),
        eq(apikey.configId, "live"), eq(apikey.enabled, true),
        sql`(${apikey.expiresAt} IS NULL OR ${apikey.expiresAt} > now())`,
        sql`(${apikey.permissions}::jsonb -> 'projects') ?| ARRAY['*', ${projectId}]`))),
    )).for("share", { of: project });
  if (!scope) fail("forbidden", "Dedicated Console project required.");
  return scope.workspaceId;
}

export function consoleInvite(config: ConsoleInviteConfig | undefined, principal: Principal, input: unknown):
  Effect.Effect<ConsoleResponse<"console.invite">, ReferralError, Database> {
  if (!config) return Effect.fail(new ReferralError({ code: "not_found", message: "Invitations unavailable." }));
  const { projectId, programId, partnerOrigin } = config;
  const intake = workspaceOperation(consoleContracts["console.invite"].request, principal, input, async (tx, body) => {
    if (principal.kind !== "user" || !await partnerInstalled(tx)) fail("forbidden", "Console account required.");
    const userId = principal.id;
    await requirePerson(tx, userId);
    const member = schema.workspaceMember;
    const [access] = await tx.select({ id: member.id }).from(member)
      .innerJoin(p.consoleAdmission, eq(p.consoleAdmission.userId, member.userId))
      .where(and(eq(member.userId, userId), eq(member.workspaceId, principal.workspaceId),
        inArray(member.role, workspaceRoles), eq(p.consoleAdmission.enabled, true))).for("share");
    if (!access) fail("forbidden", "Console membership required.");

    // Share the self-join/verification R1 key. The login is a collision check,
    // never a default external ID, even when it names a retired alias.
    const login = { kind: "individual" as const, externalId: userId };
    await lockExternalIds(tx, projectId, [login]);
    const [owner] = await tx.select({ id: p.owner.participantId, externalId: p.identity.externalId,
      verifier: p.owner.verifiedBy, evidence: p.owner.evidence }).from(p.owner)
      .leftJoin(p.identity, and(eq(p.identity.projectId, p.owner.projectId), eq(p.identity.userId, p.owner.userId),
        eq(p.identity.participantId, p.owner.participantId), eq(p.identity.origin, "console")))
      .where(and(eq(p.owner.projectId, projectId), eq(p.owner.userId, userId)));
    const historical = await participantByRef(tx, projectId, login);
    if ((owner && (!owner.externalId || (owner.verifier !== userId && !owner.evidence?.trim()))) ||
      (historical && (owner?.id !== historical.id || owner.externalId !== userId || historical.externalId !== userId)))
      fail("conflict", "Console identity requires reconciliation.");

    const workspaceId = await operatorWorkspace(tx, projectId);
    if (!owner && body.refcode) {
      // The public widget may also accept a merchant or portal issuer. This
      // installation accepts only the operator's attested Console participants.
      const [issuer] = await tx.select({ id: p.code.id }).from(p.code)
        .innerJoin(p.identity, and(eq(p.identity.projectId, p.code.projectId),
          eq(p.identity.participantId, p.code.participantId), eq(p.identity.origin, "console")))
        .where(and(eq(p.code.projectId, projectId), eq(p.code.code, body.refcode)));
      if (!issuer) fail("forbidden", "Invalid referral code.");
    }
    const externalId = owner?.externalId ?? randomUUID();
    const subject = { kind: "individual" as const, externalId };
    // legacyWidget determines first appearance and locks the configured first
    // active program before it calls provision; never pre-create the participant.
    const result = await legacyWidget(tx, { productId: projectId, sub: externalId },
      { productId: projectId, refcode: owner ? undefined : body.refcode }, {
        programId, principal,
        provision: owner ? undefined : async tx => {
          const [party] = await ensureParticipants(tx, principal, projectId, "console.invite", [subject]);
          const binding = { projectId, userId, participantId: party.id };
          await tx.insert(p.owner).values({ ...binding, verifiedBy: userId });
          await tx.insert(p.identity).values({ ...binding, ...subject, origin: "console" });
        },
      });
    return { ...result, workspaceId };
  });
  return Effect.flatMap(intake, ({ config: design, code, eventId, workspaceId }) => {
    const result = { ...design, referralLink: `${partnerOrigin}/r/${code}` };
    // Processing the committed event is the widget worker's job. The session
    // never acquires the operator's workspace or its administration rights.
    return eventId ? Effect.as(finishClassic({ kind: "system", id: "widget", workspaceId }, projectId, eventId), result)
      : Effect.succeed(result);
  });
}
