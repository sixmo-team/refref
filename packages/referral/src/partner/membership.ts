import { randomUUID } from "node:crypto";
import { partnerSchema as p, schema } from "@refref/coredb";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  ensureParticipants,
  lockExternalIds,
  lockProgramParticipant,
  participantByRef,
} from "../participants.js";
import { serverNow } from "../programs.js";
import { codeSuggestions, requestedCode, suggestCode } from "./codes.js";
import { fail, fingerprint, type Transaction } from "../service.js";
import { hasPostgresCode } from "../transaction-retry.js";

// IDs come from the authenticated session, never the enrollment payload. A
// normal native user need not have an account_state row. A ban needs an
// explicit lift, even if its historical expiry has passed.
async function requirePerson(tx: Transaction, userId: string) {
  if (!userId.trim()) fail("forbidden", "Verified person account required.");
  const [user] = await tx
    .select({ verified: schema.user.emailVerified, banned: p.accountState.banned, service: p.accountState.service })
    .from(schema.user)
    .leftJoin(p.accountState, eq(p.accountState.userId, schema.user.id))
    .where(eq(schema.user.id, userId));
  if (!user?.verified || user.banned || user.service)
    fail("forbidden", "Verified person account required.");
}

async function ownerId(tx: Transaction, projectId: string, userId: string, lock = false) {
  const query = tx
    .select({ participantId: p.owner.participantId, verifier: p.owner.verifiedBy, evidence: p.owner.evidence })
    .from(p.owner)
    .where(and(eq(p.owner.projectId, projectId), eq(p.owner.userId, userId)));
  const [owner] = await (lock ? query.for("update") : query);
  if (owner && owner.verifier !== userId && !owner.evidence?.trim())
    fail("forbidden", "Verified ownership required.");
  return owner?.participantId;
}

export async function requireOwner(tx: Transaction, userId: string, projectId: string): Promise<string> {
  await requirePerson(tx, userId);
  const id = await ownerId(tx, projectId, userId);
  if (!id) fail("forbidden", "Verified ownership required.");
  return id;
}

type Proof = { projectId: string; userId: string; participantId: string; actorId: string; evidence: string };

async function bindOwner(tx: Transaction, binding: typeof p.owner.$inferInsert) {
  const [created] = await tx.insert(p.owner).values(binding).onConflictDoNothing()
    .returning({ id: p.owner.participantId });
  if (created) return created.id;
  // Either unique key may have lost a race. Never turn a collision into a
  // transfer, or let a different attestation rewrite the original one.
  const [prior] = await tx.select({ verifiedBy: p.owner.verifiedBy, evidence: p.owner.evidence })
    .from(p.owner).where(and(
      eq(p.owner.projectId, binding.projectId), eq(p.owner.userId, binding.userId),
      eq(p.owner.participantId, binding.participantId),
    )).for("update");
  if (prior?.verifiedBy !== binding.verifiedBy || prior.evidence !== (binding.evidence ?? null))
    fail("conflict", "Ownership already established with different facts.");
  return binding.participantId;
}

export async function verifyOwnership(tx: Transaction, input: Proof): Promise<string> {
  const { projectId, participantId, userId, actorId } = input;
  const evidence = typeof input.evidence === "string" ? input.evidence.trim() : "";
  if (!evidence || evidence.length > 500) fail("invalid", "Ownership evidence required.");
  if (actorId === userId) fail("forbidden", "Independent verification required.");

  // Share the prospective self-join's R1 key even if the historical customer
  // has an unrelated external ID. R2 pins that exact customer across a rekey.
  await lockExternalIds(tx, projectId, [{ kind: "individual", externalId: userId }]);
  const party = await lockProgramParticipant(tx, projectId, participantId);
  const member = schema.workspaceMember;
  const [admin] = await tx.select({ id: member.id }).from(member)
    .innerJoin(schema.project, eq(schema.project.workspaceId, member.workspaceId))
    .innerJoin(p.projectPolicy, eq(p.projectPolicy.projectId, schema.project.id))
    .where(and(eq(schema.project.id, projectId), eq(member.userId, actorId), inArray(member.role, ["owner", "admin"])))
    .for("share", { of: member });
  if (!admin) fail("forbidden", "Project administrator required.");
  await requirePerson(tx, actorId);
  await requirePerson(tx, userId);
  if (party.kind !== "individual" || !party.externalId.trim())
    fail("conflict", "An individual with an external ID is required.");
  return bindOwner(tx, { projectId, participantId, userId, verifiedBy: actorId, evidence, verifiedAt: await serverNow(tx) });
}

type Program = typeof p.program.$inferSelect;
type EffectiveRule = Pick<typeof p.rule.$inferSelect, "id" | "type" | "origin" | "priority" | "config">;

/** Publication and acceptance both read this projection under the program lock. */
export async function partnerEffectiveRules(tx: Transaction, projectId: string, programId: string): Promise<EffectiveRule[]> {
  const { id, type, origin, priority, config } = p.rule;
  const rules = await tx.select({ id, type, origin, priority, config }).from(p.rule)
    .where(and(eq(p.rule.projectId, projectId), eq(p.rule.programId, programId), eq(p.rule.isActive, true)))
    .orderBy(asc(priority), sql`${id} COLLATE "C"`).for("share");
  if (rules.some((rule) => rule.origin === "unresolved"))
    fail("conflict", "Effective rules have unresolved provenance.");
  return rules;
}

/** Do not hash mutable presentation, enrollment switches or the publication pointer. */
export function partnerTermsFingerprint(program: Program, effectiveRules: readonly EffectiveRule[]): string {
  const { config, projectId, id, version, mode, templateId, serverTracking, startDate, endDate } = program;
  const rewardConfig = config && typeof config === "object" && "rewardConfig" in config ? config.rewardConfig : null;
  return fingerprint({
    projectId, programId: id, version, mode, templateId, serverTracking, rewardConfig,
    startDate, endDate, economics: program.approvedEconomics, effectiveRules,
  });
}

async function requireCurrentTerms(tx: Transaction, program: Program, termsId: string) {
  const rules = await partnerEffectiveRules(tx, program.projectId, program.id);
  const { terms } = p;
  // Check the newest publication, not merely the newest one that matches the
  // request. Compare the immutable snapshot to the live review independently
  // of its fingerprint; PostgreSQL retains sub-millisecond date precision.
  const [current] = await tx.select({
    id: terms.id, fingerprint: terms.fingerprint,
    matches: sql<boolean>`
      ${p.program.config} #>> '{selfService,termsId}' = ${terms.id}
      AND ${terms.version} = ${p.program.version} AND ${terms.mode} = ${p.program.mode}
      AND ${terms.startDate} IS NOT DISTINCT FROM ${p.program.startDate}
      AND ${terms.endDate} IS NOT DISTINCT FROM ${p.program.endDate}
      AND ${terms.economics} = ${p.program.approvedEconomics}
      AND ${terms.effectiveRules} = ${JSON.stringify(rules)}::jsonb`,
  }).from(terms).innerJoin(p.program, and(eq(p.program.projectId, terms.projectId), eq(p.program.id, terms.programId)))
    .where(and(eq(terms.projectId, program.projectId), eq(terms.programId, program.id)))
    .orderBy(desc(terms.createdAt), desc(terms.id)).limit(1);
  if (!current?.matches || current.id !== termsId || current.fingerprint !== partnerTermsFingerprint(program, rules))
    fail("conflict", "Review and accept the current published terms.");
}

async function issueCode(
  tx: Transaction, projectId: string, programId: string, participantId: string, chosen: string | undefined,
) {
  const options = chosen ? undefined : codeSuggestions();
  for (;;) {
    const code = chosen ?? suggestCode(options);
    if (!code) fail("conflict", "Could not allocate a referral code.");
    try {
      // The AFTER trigger can raise a cross-engine conflict even when the
      // partner code itself was free. Roll back only this generated attempt.
      const [created] = await tx.transaction((savepoint) => savepoint.insert(p.code)
        .values({ id: randomUUID(), projectId, programId, participantId, code })
        .onConflictDoNothing({ target: p.code.code }).returning({ id: p.code.id }));
      if (created) return created.id;
    } catch (error) {
      if (!hasPostgresCode(error, ["23505"], "code_key_pkey")) throw error;
    }
    if (chosen) fail("conflict", "Referral code is already in use.");
  }
}

export async function joinProgram(
  tx: Transaction, userId: string, programId: string, termsId: string, requested?: string,
): Promise<{ participantId: string; codeId: string }> {
  await requirePerson(tx, userId);
  const chosen = requested === undefined ? undefined : requestedCode(requested);
  if (chosen === null) fail("invalid", "Invalid referral code.");
  const [scope] = await tx.select({ projectId: p.program.projectId, workspaceId: schema.project.workspaceId })
    .from(p.program).innerJoin(schema.project, eq(schema.project.id, p.program.projectId))
    .where(eq(p.program.id, programId));
  if (!scope) fail("not_found", "Partner program not found.");
  const { projectId, workspaceId } = scope;
  let owned = await ownerId(tx, projectId, userId);
  const ref = { kind: "individual", externalId: userId } as const;
  if (!owned) {
    // No row locks before R1. Native inserts and rekeys take this same key.
    await lockExternalIds(tx, projectId, [ref]);
    owned = await ownerId(tx, projectId, userId);
  }
  let participantId = owned;
  if (!participantId) {
    if (await participantByRef(tx, projectId, ref))
      fail("conflict", "Existing participants require explicit ownership verification.");
    const [created] = await ensureParticipants(tx, { workspaceId, kind: "user", id: userId }, projectId, "joinProgram", [ref]);
    participantId = created.id;
  }
  await lockProgramParticipant(tx, projectId, participantId);
  const [program] = await tx.select().from(p.program)
    .where(and(eq(p.program.projectId, projectId), eq(p.program.id, programId))).for("share");
  if (!program) fail("not_found", "Partner program not found.");
  if (owned && await ownerId(tx, projectId, userId, true) !== participantId)
    fail("conflict", "Ownership changed during enrollment.");
  const [first] = await tx.select({ id: p.code.id }).from(p.code)
    .where(and(eq(p.code.projectId, projectId), eq(p.code.programId, programId), eq(p.code.participantId, participantId)))
    .orderBy(asc(p.code.createdAt), asc(p.code.id)).limit(1);
  if (program.status !== "active" || (!program.selfService && !first))
    fail("forbidden", "Enrollment is closed.");
  await requireCurrentTerms(tx, program, termsId);
  await requirePerson(tx, userId);
  const now = await serverNow(tx);
  if ((program.startDate && program.startDate > now) || (program.endDate && program.endDate < now))
    fail("forbidden", "Program is outside its active period.");
  if (!owned) await bindOwner(tx, { projectId, userId, participantId, verifiedBy: userId, verifiedAt: now });
  const codeId = first?.id ?? await issueCode(tx, projectId, programId, participantId, chosen);
  await tx.insert(p.acceptance).values({
    id: randomUUID(), projectId, programId, participantId, userId, termsId, createdAt: now, updatedAt: now,
  }).onConflictDoNothing({ target: [p.acceptance.projectId, p.acceptance.programId, p.acceptance.userId, p.acceptance.termsId] });
  return { participantId, codeId };
}
