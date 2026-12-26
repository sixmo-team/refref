import {
  inputRefcodeSchema, legacyWidgetConfigSchema, type LegacyClaims, type LegacyWidgetRequest,
} from "@refref/api-contracts/v1";
import { partnerInstalled, partnerSchema as p, schema } from "@refref/coredb";
import { and, asc, desc, eq, notExists } from "drizzle-orm";
import { Effect } from "effect";
import { lockLinkProject } from "../link-destinations.js";
import {
  ensureParticipants, lockExternalIds, lockProgramParticipant, participantByRef, updateParticipantProfile,
} from "../participants.js";
import { serverNow } from "../programs.js";
import { fail, transaction, type Principal, type Transaction } from "../service.js";
import { finishClassic } from "./commission.js";
import { admitsClassicEvents, recordWidgetSignup } from "./events.js";
import { activeAt, currentTermsId, issueCode, requireOwner, requirePerson } from "./membership.js";
import { settingsOf } from "./program-policy.js";
import { checkBuyer } from "./resolve.js";

type Program = typeof p.program.$inferSelect;
type Profile = "partner" | "direct";

// A server adapter, never a request DTO. Core owns the configured ID pair,
// session and explicit provisioning; it cannot assert that a person is new.
export type ConsoleWidgetSession = {
  principal: Extract<Principal, { kind: "user" }>;
  programId: string;
  provision?: (tx: Transaction) => Promise<void>;
};

// A merchant's signed external ID is not a RefRef login. Only an existing
// classic binding can identify a returning widget subject. For a public code,
// an independently verified portal owner is also valid proof of its issuer.
async function checkIssuer(tx: Transaction, program: Program, participantId: string, termsId: string | null,
  subject?: string, session?: ConsoleWidgetSession) {
  const { projectId } = program;
  const { participant } = schema;
  const [proof] = await tx.select({ externalId: participant.externalId, binding: p.identity.externalId, userId: p.owner.userId })
    .from(participant)
    .leftJoin(p.identity, and(eq(p.identity.projectId, participant.projectId), eq(p.identity.participantId, participant.id),
      eq(p.identity.origin, session ? "console" : "classic")))
    .leftJoin(p.owner, and(eq(p.owner.projectId, participant.projectId), eq(p.owner.participantId, participant.id)))
    .where(and(eq(participant.projectId, projectId), eq(participant.id, participantId), eq(participant.kind, "individual")));
  if (!proof || (subject !== undefined && (proof.binding !== subject || proof.externalId !== subject)))
    fail("forbidden", "Unverified widget subject.");
  if (session && proof.userId !== session.principal.id) fail("forbidden", "Invalid Console binding.");
  if (proof.userId !== null) {
    if (await requireOwner(tx, proof.userId, projectId) !== participantId) fail("forbidden", "Invalid code owner.");
  } else if (termsId || !proof.binding || proof.binding !== proof.externalId) fail("forbidden", "Invalid code owner.");
  if (termsId) {
    const [accepted] = await tx.select({ id: p.acceptance.id }).from(p.acceptance).where(and(
      eq(p.acceptance.projectId, projectId), eq(p.acceptance.programId, program.id),
      eq(p.acceptance.participantId, participantId), eq(p.acceptance.termsId, termsId),
    ));
    if (!accepted) fail("forbidden", "Current acceptance required.");
  }
}

/** Within the caller's transaction. Only verified claims choose the project and
 * subject. Neither an init body nor an operator workspace can select a program.
 * Return a code, not a stored URL: each trusted adapter owns its public origin. */
export async function legacyWidget(tx: Transaction, claims: LegacyClaims, input: LegacyWidgetRequest,
  source: Profile | ConsoleWidgetSession = "partner") {
  const session = typeof source === "string" ? undefined : source;
  const { productId: projectId, sub: externalId, name, email } = claims;
  if (input.productId !== projectId) fail("forbidden", "Product ID mismatch.");
  if (!await partnerInstalled(tx)) fail("not_found", "Widget not available.");
  const [scope] = await tx.select({ workspaceId: schema.project.workspaceId, environment: schema.project.environment, ingress: p.projectPolicy.ingress,
    customerKind: p.projectPolicy.customerKind }).from(p.projectPolicy)
    .innerJoin(schema.project, eq(schema.project.id, p.projectPolicy.projectId))
    // An operator project is reserved for its own session-backed entrypoint,
    // including subjects that have not yet been provisioned there.
    .where(and(eq(p.projectPolicy.projectId, projectId), session ? undefined : notExists(tx.select({ id: p.identity.participantId })
      .from(p.identity).where(and(eq(p.identity.projectId, projectId), eq(p.identity.origin, "console"))))));
  if (!scope || scope.customerKind !== "individual") fail("forbidden", "Widget not available.");
  if (session) {
    const { principal } = session;
    if (principal.kind !== "user" || scope.environment !== "live" || scope.ingress !== "partner" ||
      name !== undefined || email !== undefined) fail("forbidden", "Invalid Console project.");
    await requirePerson(tx, principal.id);
    const member = schema.workspaceMember;
    const [access] = await tx.select({ id: member.id }).from(member).where(and(
      eq(member.workspaceId, principal.workspaceId), eq(member.userId, principal.id),
    )).for("share");
    if (!access) fail("forbidden", "Invalid Console session.");
  }
  const ref = { kind: "individual" as const, externalId };
  await lockExternalIds(tx, projectId, [ref]);
  const existing = await participantByRef(tx, projectId, ref);
  if (existing) await lockProgramParticipant(tx, projectId, existing.id);
  await lockLinkProject(tx, projectId);
  const [program] = await tx.select().from(p.program).where(and(eq(p.program.projectId, projectId), eq(p.program.status, "active")))
    .orderBy(asc(p.program.createdAt), asc(p.program.id)).limit(1).for("share");
  if (!program) fail("invalid", "No active program.");
  if (session && (program.id !== session.programId || !admitsClassicEvents(program)))
    fail("forbidden", "Invalid Console program.");
  const config = settingsOf(program.config);
  const design = legacyWidgetConfigSchema.safeParse(config.widgetConfig);
  if (!design.success) fail("not_found", "Widget configuration not found.");
  if (!activeAt(program, await serverNow(tx)) || program.mode === "offer") fail("forbidden", "Widget not available.");

  // A closed or expired publication is not a pre-portal campaign. The widget
  // never grants portal ownership or records an acceptance on somebody's behalf.
  const [publication] = await tx.select({ id: p.terms.id }).from(p.terms).where(and(
    eq(p.terms.projectId, projectId), eq(p.terms.programId, program.id),
  )).limit(1);
  const termsId = publication && existing ? await currentTermsId(tx, program) : null;
  if ((publication || program.selfService || config.selfService !== undefined) && !termsId)
    fail("forbidden", "Current acceptance required.");
  if (existing) await checkIssuer(tx, program, existing.id, termsId, externalId, session);
  if (scope.ingress === "mixed") {
    if (!existing) fail("forbidden", "Unmapped participant.");
    const [mapped] = await tx.select({ id: p.purchaseDomain.id }).from(p.purchaseScope)
      .innerJoin(p.purchaseDomain, and(eq(p.purchaseDomain.projectId, p.purchaseScope.projectId),
        eq(p.purchaseDomain.id, p.purchaseScope.domainId)))
      .where(and(eq(p.purchaseScope.projectId, projectId), eq(p.purchaseScope.participantId, existing.id),
        eq(p.purchaseDomain.engine, "partner")));
    if (!mapped) fail("forbidden", "Unmapped participant.");
  }

  let incoming: typeof p.code.$inferSelect | undefined;
  if (input.refcode !== undefined) {
    const canonical = inputRefcodeSchema.safeParse(input.refcode);
    if (!canonical.success) fail("forbidden", "Invalid referral code.");
    [incoming] = await tx.select().from(p.code).where(and(eq(p.code.projectId, projectId), eq(p.code.programId, program.id),
      eq(p.code.code, canonical.data), eq(p.code.isActive, true))).for("share");
    if (!incoming || incoming.participantId === existing?.id) fail("forbidden", "Invalid referral code.");
    await checkIssuer(tx, program, incoming.participantId, termsId);
    if (scope.ingress === "mixed") await checkBuyer(tx, projectId, externalId, incoming.participantId,
      scope.customerKind, scope.ingress, false);
  }

  // The participant lock serializes first issuance with portal/admin writers.
  // Active first leaves a disabled row as evidence that replacement is forbidden.
  const [own] = existing ? await tx.select({ code: p.code.code, active: p.code.isActive }).from(p.code)
    .where(and(eq(p.code.projectId, projectId), eq(p.code.programId, program.id), eq(p.code.participantId, existing.id)))
    .orderBy(desc(p.code.isActive), desc(p.code.createdAt), desc(p.code.id)).limit(1).for("share") : [];
  if (own ? !own.active : !admitsClassicEvents(program) || !!termsId || !!config.serverProposal)
    fail("forbidden", "Code issuance is not allowed.");

  if (!existing && incoming) {
    // An imported referral can predate the participant map. Do not silently
    // bind a second referrer (or pay for an already recorded signup).
    const [prior] = await tx.select({ id: p.referral.id }).from(p.referral).where(and(
      eq(p.referral.projectId, projectId), eq(p.referral.externalId, externalId),
    )).limit(1);
    if (prior) fail("conflict", "Existing referral requires reconciliation.");
  }

  let party = existing;
  if (!party && session) {
    if (!session.provision) fail("forbidden", "Verified Console identity required.");
    await session.provision(tx);
    party = await participantByRef(tx, projectId, ref);
    if (!party) fail("forbidden", "Verified Console identity required.");
    await checkIssuer(tx, program, party.id, termsId, externalId, session);
  }
  if (!party) {
    const principal = { kind: "system", id: "widget", workspaceId: scope.workspaceId } as const;
    [party] = await ensureParticipants(tx, principal, projectId, "partner.widget", [ref]);
    await tx.insert(p.identity).values({ ...ref, projectId, participantId: party.id, origin: "classic" });
  }
  if (name !== undefined || email !== undefined) await updateParticipantProfile(tx, projectId, party.id, { name, email });
  const profile = source === "direct" ? "direct" : "partner";
  const eventId = !existing && incoming ? await recordWidgetSignup(tx, profile, party, incoming, { name, email }) : undefined;
  let code = own?.code;
  if (!code) {
    const id = await issueCode(tx, projectId, program.id, party.id, undefined);
    const [issued] = await tx.select({ code: p.code.code }).from(p.code).where(and(eq(p.code.projectId, projectId), eq(p.code.id, id)));
    if (!issued) throw new Error("Widget code was not issued.");
    code = issued.code;
  }
  const { referralLink: _storedLink, ...presentation } = design.data;
  return { config: presentation, code, eventId };
}

export function initializeLegacyWidget(workspaceId: string, claims: LegacyClaims, input: LegacyWidgetRequest, profile: Profile) {
  const principal = { kind: "system", id: "widget", workspaceId } as const;
  const intake = transaction(principal, claims.productId, tx => legacyWidget(tx, claims, input, profile));
  return Effect.flatMap(intake, ({ config, code, eventId }) => eventId
    ? Effect.as(finishClassic(principal, claims.productId, eventId), { config, code })
    : Effect.succeed({ config, code }));
}
