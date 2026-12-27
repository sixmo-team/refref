import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { consoleContracts, type ConsoleRequest } from "@refref/api-contracts/apps/v1";
import { classicPurchaseSchema, classicSignupSchema, inputRefcodeSchema, type ClassicSignup } from "@refref/api-contracts/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import { isBuiltInEventType, type PartnerKey } from "@refref/types";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  factParties, lockCodeOwners, lockExternalIds, lockParty, participantByRef, updateParticipantProfile, type Participant,
} from "../participants.js";
import { serverNow } from "../programs.js";
import { fail, transaction, type Principal, type Transaction } from "../service.js";
import { finishAdjustments } from "./adjustment-posting.js";
import { admin, project, readProgram } from "./admission.js";
import { finishClassic } from "./commission.js";
import { activeAt } from "./membership.js";
import { checkOfferHold, lockOrder } from "./order.js";
import { settingsOf } from "./program-policy.js";
import { snapshotClassicRules } from "./rules.js";
import { partnerKeyMember, requireTenantIdentity } from "./scope.js";

type Policy = Pick<typeof p.projectPolicy.$inferSelect, "projectId" | "customDefinitionIds" | "customerKind" | "ingress">;
type Referral = Pick<typeof p.referral.$inferSelect, "id" | "programId" | "referrerId" | "codeId" | "externalId">;
type Manual = ConsoleRequest<"partner.eventCreate">;
type Intake = {
  eventType: string;
  programId: string | null;
  participant?: Participant;
  referrals: Referral[];
  metadata: NonNullable<Manual["metadata"]>;
} & ({ transport: "web"; profile: "partner" } | {
  transport: "api"; profile: "direct" | "partner"; timestamp?: string; currency?: string;
});

// PostgreSQL cannot store NUL; a lone UTF-16 surrogate would become a
// different identifier when encoded as UTF-8. Never silently change facts.
function checkText(value: string) {
  if (/[\u0000\uD800-\uDFFF]/u.test(value)) fail("invalid", "Invalid text in event.");
}

async function policyFor(tx: Transaction, projectId: string): Promise<Policy> {
  const { customDefinitionIds, customerKind, ingress } = p.projectPolicy;
  const [policy] = await tx.select({ projectId: p.projectPolicy.projectId, customDefinitionIds, customerKind, ingress })
    .from(p.projectPolicy).where(eq(p.projectPolicy.projectId, projectId));
  if (!policy) fail("not_found", "Partner project not found.");
  return policy;
}

// Definitions are shared, but access to a custom ID is never inferred from its name.
async function definition(tx: Transaction, policy: Policy, type: string) {
  const d = p.eventDefinition;
  const fields = { id: d.id, name: d.name, type: d.type };
  const builtIn = isBuiltInEventType(type);
  const lookup = () => tx.select(fields).from(d).where(and(eq(d.type, type),
    builtIn ? undefined : inArray(d.id, policy.customDefinitionIds)));
  const [existing] = await lookup();
  if (existing) return existing;
  if (!builtIn) fail("forbidden", "Event type not available to this project.");
  const [created] = await tx.insert(d).values({ id: randomUUID(), type, name: type === "signup" ? "User Signup" : "Purchase" })
    .onConflictDoNothing({ target: d.type }).returning(fields);
  if (created) return created;
  // The competing first writer may not have been visible to the INSERT's snapshot.
  const [winner] = await lookup();
  if (!winner) fail("conflict", "Event definition not available.");
  return winner;
}

export async function definitionId(tx: Transaction, projectId: string, type: string): Promise<string> {
  return (await definition(tx, await policyFor(tx, projectId), type)).id;
}

async function checkParties(tx: Transaction, policy: Policy, party: Participant | undefined, referral?: Referral) {
  const { projectId, customerKind } = policy;
  if (party && party.kind !== customerKind) fail("forbidden", "Invalid participant kind.");
  if (party && customerKind === "group") await requireTenantIdentity(tx, projectId, party.id, party.externalId);
  if (referral) {
    const attendee = party?.externalId === referral.externalId ? party :
      await participantByRef(tx, projectId, { kind: customerKind, externalId: referral.externalId });
    const individual = customerKind === "group" ? await participantByRef(tx, projectId,
      { kind: "individual", externalId: referral.externalId }) : undefined;
    if ((party && attendee?.id !== party.id) || attendee?.id === referral.referrerId || individual?.id === referral.referrerId)
      fail("forbidden", "Referral does not match the participant.");
  }
  if (policy.ingress !== "mixed") return;
  if (!party) fail("forbidden", "Unmapped participant.");
  const { purchaseScope: scope, purchaseDomain: domain } = p;
  const [mapped] = await tx.select({ id: domain.id }).from(scope)
    .innerJoin(domain, and(eq(domain.projectId, scope.projectId), eq(domain.id, scope.domainId)))
    .where(and(eq(scope.projectId, projectId), eq(scope.participantId, party.id), eq(domain.engine, "partner")));
  if (!mapped) fail("forbidden", "Unmapped participant.");
  if (referral) {
    const [self] = await tx.select({ id: scope.participantId }).from(scope).where(and(
      eq(scope.projectId, projectId), eq(scope.domainId, mapped.id), eq(scope.participantId, referral.referrerId),
    ));
    if (self) fail("forbidden", "Self-referral is not allowed.");
  }
}

export function admitsClassicEvents(program: typeof p.program.$inferSelect) {
  const config = settingsOf(program.config);
  return program.mode === "classic" && !program.serverTracking && !config.serverTracking &&
    !settingsOf(config.rewardConfig).firstPaidOnly &&
    !(config.rewardConfig != null && program.templateId === "double-sided");
}

async function record(tx: Transaction, policy: Policy, input: Intake) {
  const { projectId } = policy;
  const { eventType, programId, participant, referrals, metadata, transport, profile } = input;
  const participantId = participant?.id ?? null;
  const [referral] = referrals;
  const referralId = referral?.id ?? null;
  const businessKey = eventType === "purchase" ? metadata.orderId : null;
  if (eventType === "purchase" && (!businessKey?.trim() || businessKey.length > 200))
    fail("invalid", "Purchase requires an order ID of 1 to 200 characters.");

  if (businessKey) checkText(businessKey);
  if (transport !== "api" || eventType !== "signup")
    await lockCodeOwners(tx, projectId, referrals.map(row => row.referrerId));
  const order = businessKey ? await lockOrder(tx, projectId, businessKey) : null;
  if (order?.previous) {
    const { event, purchase } = order.previous;
    // API attribution is derived. A later signup or new referral must never
    // change the original purchase or make an exact retry fail.
    if (event.mode !== "classic") fail("conflict", "Order already assigned to a different contract.");
    if (event.outcome === "unknown" || event.transport !== transport ||
      event.programId !== programId || purchase.sourceNamespaceId !== order.sourceNamespaceId ||
      (transport === "web" && (event.participantId !== participantId || event.referralId !== referralId)) ||
      !isDeepStrictEqual(event.metadata, metadata))
      fail("facts_conflict", "Order already accepted with different facts.");
    return event.id;
  }
  if (referrals.length > 1) fail("conflict", "Reconcile competing referrals before recording the order.");
  if (referral && programId && referral.programId !== programId) fail("forbidden", "Referral does not match the program.");
  await checkParties(tx, policy, participant, referral);
  if (businessKey && policy.customerKind === "group" && participantId && (metadata.orderAmount ?? 0) > 0)
    await checkOfferHold(tx, projectId, participantId, referral?.codeId ?? null, false);

  // A direct signup may have a program-scoped referral but no event program.
  // Check that program without granting its rewards to the unscoped event.
  const linkedId = programId ?? referral?.programId;
  const linked = linkedId ? await readProgram(tx, projectId, linkedId, "share") : null;
  const receivedAt = await serverNow(tx);
  if (linked && (!activeAt(linked, receivedAt) || !admitsClassicEvents(linked)))
    fail("forbidden", "Program does not admit classic events.");
  const selected = await definition(tx, policy, eventType);
  const rules = programId ? await tx.select().from(p.rule).where(and(
    eq(p.rule.projectId, projectId), eq(p.rule.programId, programId),
  )).for("share") : [];
  const facts = { projectId, programId, participantId, profile, transport, metadata };
  const snapshot = snapshotClassicRules({ ...facts, policy, program: programId ? linked : null, rules,
    definition: selected, receivedAt, referrerId: referral?.referrerId ?? null });
  const eventId = randomUUID();
  await tx.insert(p.event).values({ ...facts, id: eventId, mode: "classic", definitionId: selected.id,
    referralId, codeId: referral?.codeId, businessKey, occurredAt: receivedAt,
    ruleSnapshot: input.transport === "api" && input.timestamp ? { ...snapshot, inputTimestamp: input.timestamp } : snapshot });
  if (order && businessKey) {
    await tx.insert(p.purchase).values({
      id: randomUUID(), projectId, eventId, mode: "classic", programId, buyerId: participantId,
      sourceNamespaceId: order.sourceNamespaceId, resourceType: "order", externalResourceId: businessKey,
      currency: input.transport === "api" ? input.currency : null,
    });
    // The order now belongs to V1. Parked debits need review, never a
    // proportional calculation based on an unverified major-unit amount.
    await finishAdjustments(tx, { productId: projectId, sourceNamespaceId: order.sourceNamespaceId,
      resourceType: "order", orderId: businessKey });
  }
  return eventId;
}

async function bindSignup(tx: Transaction, projectId: string, code: typeof p.code.$inferSelect,
  externalId: string, name?: string, email?: string, existingBuyerId?: string): Promise<Referral> {
  // Code ownership is immutable. Recheck the mutable flag under R3 before binding.
  await lockCodeOwners(tx, projectId, [code.participantId]);
  const [locked] = await tx.select({ active: p.code.isActive }).from(p.code)
    .where(and(eq(p.code.projectId, projectId), eq(p.code.id, code.id))).for("share");
  if (!locked?.active) fail("forbidden", "Invalid referral code.");
  // The buyer lock serializes retries. Only the binding repeats: signup
  // has no caller event key, and a frozen order owns its own referral.
  if (existingBuyerId) {
    const { referral: r, event: e, eventDefinition: d } = p;
    const [prior] = await tx.select({ id: r.id, externalId: r.externalId, programId: r.programId,
      codeId: r.codeId, referrerId: r.referrerId }).from(r)
      .innerJoin(e, and(eq(e.projectId, r.projectId), eq(e.referralId, r.id), eq(e.codeId, code.id)))
      .innerJoin(d, eq(d.id, e.definitionId))
      .where(and(eq(r.projectId, projectId), eq(r.externalId, externalId), eq(r.programId, code.programId),
        eq(r.codeId, code.id), eq(e.participantId, existingBuyerId), eq(e.mode, "classic"), eq(d.type, "signup")))
      .orderBy(r.createdAt, r.id).limit(1);
    if (prior) return prior;
  }
  const referral = { id: randomUUID(), externalId, programId: code.programId, codeId: code.id, referrerId: code.participantId };
  await tx.insert(p.referral).values({ ...referral, projectId, appliedCode: code.code, name, email });
  return referral;
}

// Widget intake has already locked and created the first subject. It always
// knows the program, including on B, and has no client event timestamp.
export async function recordWidgetSignup(tx: Transaction, profile: "direct" | "partner",
  participant: Participant, code: typeof p.code.$inferSelect, contact: { name?: string; email?: string }) {
  const { projectId, externalId } = participant;
  const policy = await policyFor(tx, projectId);
  const referral = await bindSignup(tx, projectId, code, externalId, contact.name, contact.email);
  return record(tx, policy, { transport: "api", profile, eventType: "signup", programId: code.programId,
    participant, referrals: [referral], metadata: { schemaVersion: 1, source: "auto", reason: "Widget initialization with referral code" } });
}

async function signup(tx: Transaction, principal: Principal, policy: Policy, profile: "direct" | "partner", body: ClassicSignup) {
  const { projectId, customerKind: kind } = policy;
  const { userId: externalId, name, email, refcode } = body.payload;
  checkText(externalId);
  if (name) checkText(name);
  const ref = { kind, externalId };
  await lockExternalIds(tx, projectId, [ref]);
  const existing = await participantByRef(tx, projectId, ref);
  if (kind === "group" && existing?.externalId !== externalId) fail("forbidden", "Classic signup requires a current tenant.");
  let code: typeof p.code.$inferSelect | undefined;
  if (refcode !== undefined) {
    const canonical = inputRefcodeSchema.safeParse(refcode);
    if (!canonical.success) fail("forbidden", "Invalid referral code.");
    [code] = await tx.select().from(p.code).where(and(eq(p.code.projectId, projectId),
      eq(p.code.code, canonical.data), eq(p.code.isActive, true)));
    if (!code || (body.programId && code.programId !== body.programId) || code.participantId === existing?.id)
      fail("forbidden", "Invalid referral code.");
  }
  const participant = existing ? await lockParty(tx, projectId, existing.id, "no key update") :
    (await factParties(tx, principal, projectId, "partner.signup", ref)).party;
  if (!existing) {
    await tx.insert(p.identity).values({ projectId, participantId: participant.id, kind, externalId, origin: "classic" });
    if (name !== undefined || email !== undefined) await updateParticipantProfile(tx, projectId, participant.id, { name, email });
  }
  const referrals = code ? [await bindSignup(tx, projectId, code, externalId, name, email, existing?.id)] : [];
  return record(tx, policy, { transport: "api", profile, eventType: "signup", timestamp: body.timestamp,
    programId: body.programId ?? (profile === "partner" ? referrals[0]?.programId : null) ?? null,
    participant, referrals, metadata: { schemaVersion: 1, source: "api" } });
}

export function acceptClassic({ id, issuedBy, grant }: PartnerKey, profile: "direct" | "partner",
  kind: "signup" | "purchase", input: unknown) {
  const { projectId, workspaceId, environment } = grant;
  const principal: Principal = { kind: "api_key", id, workspaceId, environment, projectIds: [projectId] };
  const intake = transaction(principal, projectId, async tx => {
    if (grant.programId !== null || grant.actions.length !== 1 || grant.actions[0] !== "classic" ||
      !await partnerKeyMember(tx, issuedBy, grant)) fail("forbidden", "Partner key not allowed.");
    const policy = await policyFor(tx, projectId);
    if (kind === "signup") {
      const body = classicSignupSchema.safeParse(input);
      if (!body.success || !body.data.payload.userId.trim()) fail("invalid", "Invalid request body.");
      if (body.data.productId !== projectId) fail("forbidden", "Partner key not allowed.");
      return signup(tx, principal, policy, profile, body.data);
    }
    const parsed = classicPurchaseSchema.safeParse(input);
    if (!parsed.success || !parsed.data.payload.userId.trim()) fail("invalid", "Invalid request body.");
    const { timestamp, productId, programId, payload: { userId, orderId, orderAmount, currency, productIds } } = parsed.data;
    if (productId !== projectId) fail("forbidden", "Partner key not allowed.");
    checkText(userId);
    checkText(currency);
    productIds?.forEach(checkText);
    const ref = { kind: policy.customerKind, externalId: userId };
    await lockExternalIds(tx, projectId, [ref]);
    const named = await participantByRef(tx, projectId, ref);
    const participant = named && await lockParty(tx, projectId, named.id, "no key update");
    if (policy.customerKind === "group" && participant && participant.externalId !== userId)
      fail("conflict", "Unverified tenant.");
    const r = p.referral, retired = schema.participantRekey;
    // Repeated signups through the same code agree. Two different owners,
    // programs or codes require reconciliation, not an arbitrary LIMIT 1.
    const referrals = participant ? await tx.selectDistinctOn([r.programId, r.referrerId, r.codeId], {
      id: r.id, programId: r.programId, referrerId: r.referrerId, codeId: r.codeId, externalId: r.externalId,
    }).from(r).where(and(eq(r.projectId, projectId), programId ? eq(r.programId, programId) : undefined,
      or(eq(r.externalId, participant.externalId), inArray(r.externalId,
        tx.select({ id: retired.previousExternalId }).from(retired).where(and(
          eq(retired.projectId, projectId), eq(retired.participantId, participant.id),
        )))),
    )).orderBy(r.programId, r.referrerId, r.codeId, r.createdAt, r.id).limit(2) : [];
    return record(tx, policy, { transport: "api", profile, eventType: "purchase", programId: programId ?? null,
      participant, referrals, timestamp, currency, metadata: { schemaVersion: 1, source: "api", orderId, orderAmount,
        ...(productIds !== undefined && { productIds }), customData: { userId, currency } } });
  });
  return Effect.flatMap(intake, eventId => Effect.map(finishClassic(principal, projectId, eventId), () => ({
    success: true as const, message: kind === "signup" ? "Signup tracked successfully." : "Purchase tracked successfully.", eventId,
  })));
}

const acceptManual = admin(consoleContracts["partner.eventCreate"].request.extend(project), async (tx, body) => {
  const { projectId, eventType, participantId, referralId } = body;
  const policy = await policyFor(tx, projectId);
  const participant = participantId ? await lockParty(tx, projectId, participantId, "no key update") : undefined;
  const referrals = referralId ? await tx.select().from(p.referral).where(and(
    eq(p.referral.projectId, projectId), eq(p.referral.id, referralId),
  )) : [];
  if (referralId && !referrals.length) fail("not_found", "Referral not found.");
  const eventId = await record(tx, policy, { transport: "web", profile: "partner", eventType, participant, referrals,
    programId: body.programId ?? null, metadata: body.metadata ?? { schemaVersion: 1, source: "api" } });
  return { projectId, eventId };
});

export function createPartnerEvent(principal: Principal, input: unknown) {
  return Effect.flatMap(acceptManual(principal, input), ({ projectId, eventId }) =>
    Effect.map(finishClassic(principal, projectId, eventId), () => ({ eventId })));
}

export const updatePartnerEventStatus = admin(consoleContracts["partner.eventStatus"].request.extend(project),
  async (tx, { projectId, id, status, reason }, actor) => {
    const e = p.event;
    const [event] = await tx.select({ mode: e.mode, outcome: e.outcome, status: e.status, revision: e.statusRevision })
      .from(e).where(and(eq(e.projectId, projectId), eq(e.id, id))).for("update");
    if (!event) fail("not_found", "Event not found.");
    if (event.mode !== "classic" || event.outcome === "unknown") fail("forbidden", "This event is read-only.");
    if (event.status === status) fail("conflict", "Event already has that status.");
    // P03 applies this audited transition atomically. Never rerun issuance from PATCH.
    await tx.insert(p.eventStatusHistory).values({ projectId, eventId: id, actorId: actor.id, reason,
      revision: event.revision + 1, fromStatus: event.status, toStatus: status, changedAt: sql`clock_timestamp()` });
    return { id, status };
  });
