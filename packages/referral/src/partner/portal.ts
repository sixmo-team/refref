import {
  portalContracts as contracts, portalTermsSnapshot, type PortalOperation, type PortalRequest, type PortalResponse,
} from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, schema, verifiedPerson } from "@refref/coredb";
import type { Database } from "@refref/coredb/effect";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Effect } from "effect";
import { z } from "zod";
import { lockLinkProject } from "../link-destinations.js";
import { lockProgramParticipant } from "../participants.js";
import { serverNow } from "../programs.js";
import { credentialOperation, fail, type ReferralError, type Transaction } from "../service.js";
import { consentEconomics } from "./admission.js";
import { codeStats } from "./code-stats.js";
import { codeSuggestions, requestedCode } from "./codes.js";
import { activeAt, codeActivation, currentTermsId, issueCode, joinProgram, ownerId, requireOwner, requirePerson } from "./membership.js";
import { ownerCommissions, ownerPayouts, ownerWallet } from "./payout-views.js";
import { requestWithdrawal } from "./payouts.js";
import { settingsOf } from "./program-policy.js";

type Program = typeof p.program.$inferSelect;
const codeFields = { codeId: p.code.id, code: p.code.code, isActive: p.code.isActive, programId: p.code.programId };
const codeOrder = [asc(p.code.createdAt), asc(p.code.id)];
const ownerProof = or(eq(p.owner.verifiedBy, p.owner.userId), sql`${p.owner.evidence} ~ '[^[:space:]]'`);

async function memberships(tx: Transaction, userId: string) {
  await requirePerson(tx, userId);
  return tx.select({ projectId: p.owner.projectId, projectName: schema.project.name,
    environment: schema.project.environment, verifiedAt: p.owner.verifiedAt })
    .from(p.owner).innerJoin(schema.project, eq(schema.project.id, p.owner.projectId))
    .where(and(eq(p.owner.userId, userId), ownerProof))
    .orderBy(asc(schema.project.name), asc(p.owner.projectId));
}

async function summary(tx: Transaction, userId: string, { projectId }: PortalRequest<"summary">) {
  const participantId = await requireOwner(tx, userId, projectId, "not_found");
  const programs = new Map<string, PortalResponse<"summary">["programs"][number]>();
  const fields = { programName: p.program.name, status: p.program.status };
  const codes = await tx.select({ ...codeFields, ...fields }).from(p.code)
    .innerJoin(p.program, and(eq(p.program.projectId, p.code.projectId), eq(p.program.id, p.code.programId)))
    .where(and(eq(p.code.projectId, projectId), eq(p.code.participantId, participantId)))
    .orderBy(asc(p.program.name), asc(p.program.id), ...codeOrder);
  const history = await tx.select({ ...fields, programId: p.acceptance.programId, termsId: p.acceptance.termsId,
    acceptedAt: p.acceptance.createdAt, publishedAt: p.terms.createdAt, version: p.terms.version })
    .from(p.acceptance)
    .innerJoin(p.terms, and(eq(p.terms.id, p.acceptance.termsId), eq(p.terms.projectId, p.acceptance.projectId),
      eq(p.terms.programId, p.acceptance.programId)))
    .innerJoin(p.program, and(eq(p.program.projectId, p.terms.projectId), eq(p.program.id, p.terms.programId)))
    .where(and(eq(p.acceptance.projectId, projectId), eq(p.acceptance.userId, userId), eq(p.acceptance.participantId, participantId)))
    .orderBy(desc(p.acceptance.createdAt), desc(p.terms.createdAt), desc(p.terms.id));
  function program({ programId, programName, status }: { programId: string; programName: string; status: string }) {
    let row = programs.get(programId);
    if (!row) {
      row = { programId, programName, status, canActivateCodes: false, codes: [], acceptances: [] };
      programs.set(programId, row);
    }
    return row;
  }
  for (const row of codes) program(row).codes.push({ codeId: row.codeId, programId: row.programId, code: row.code, isActive: row.isActive });
  for (const row of history) program(row).acceptances.push({ termsId: row.termsId, version: row.version,
    acceptedAt: row.acceptedAt, publishedAt: row.publishedAt });
  if (history.length) {
    // A previous acceptance is not permission. Re-use the write-side review
    // and fingerprint checks once per active program, not once per code.
    const live = await tx.select({ program: p.program }).from(p.program)
      .innerJoin(schema.project, eq(schema.project.id, p.program.projectId))
      .where(and(eq(p.program.projectId, projectId), eq(schema.project.environment, "live"),
        eq(p.program.status, "active"), inArray(p.program.id, [...programs.keys()])));
    const now = await serverNow(tx);
    for (const { program } of live) {
      const row = programs.get(program.id)!;
      if (!row.acceptances.length || !activeAt(program, now)) continue;
      const current = await currentTermsId(tx, program);
      row.canActivateCodes = row.acceptances.some(item => item.termsId === current);
    }
  }
  return { projectId, programs: [...programs.values()] };
}

const portalProgram = alias(p.program, "portal_program");

async function liveProgram(tx: Transaction, programId: string, projectId?: string) {
  const g = portalProgram;
  const [row] = await tx.select({ program: g }).from(g)
    .innerJoin(schema.project, eq(schema.project.id, g.projectId))
    .where(and(eq(g.id, programId), eq(schema.project.environment, "live"),
      projectId !== undefined ? eq(g.projectId, projectId) : undefined)).for("share", { of: g });
  if (!row) fail("not_found", "Partner program not found.");
  return row.program;
}

async function accepted(tx: Transaction, userId: string, program: Program, termsId: string) {
  const [row] = await tx.select({ id: p.acceptance.id }).from(p.acceptance)
    .innerJoin(p.owner, and(eq(p.owner.projectId, p.acceptance.projectId), eq(p.owner.userId, p.acceptance.userId),
      eq(p.owner.participantId, p.acceptance.participantId)))
    .where(and(eq(p.acceptance.projectId, program.projectId), eq(p.acceptance.programId, program.id),
      eq(p.acceptance.userId, userId), eq(p.acceptance.termsId, termsId), ownerProof));
  return !!row;
}

async function document(tx: Transaction, program: Program, termsId: string) {
  const { projectId, id: programId, name: programName } = program;
  const t = p.terms;
  const [terms] = await tx.select({ publishedAt: t.createdAt, version: t.version, body: t.body, mode: t.mode,
    startDate: t.startDate, endDate: t.endDate, economics: t.economics, effectiveRules: t.effectiveRules })
    .from(t).where(and(eq(t.id, termsId), eq(t.projectId, projectId), eq(t.programId, programId)));
  if (!terms) fail("not_found", "Rules not found.");
  const { mode, economics, effectiveRules, ...publicTerms } = terms;
  return { projectId, programId, programName, termsId, ...publicTerms, economics: consentEconomics(mode, economics),
    effectiveRules: portalTermsSnapshot.shape.effectiveRules.parse(effectiveRules) };
}

async function rules(tx: Transaction, userId: string | null, termsId: string) {
  const g = portalProgram;
  const [scope] = await tx.select({ program: g, workspaceId: schema.project.workspaceId, environment: schema.project.environment })
    .from(p.terms).innerJoin(g, and(eq(g.projectId, p.terms.projectId), eq(g.id, p.terms.programId)))
    .innerJoin(schema.project, eq(schema.project.id, g.projectId))
    .where(eq(p.terms.id, termsId)).for("share", { of: g });
  if (!scope) fail("not_found", "Rules not found.");
  const { program, workspaceId, environment } = scope;
  const current = await currentTermsId(tx, program) === termsId;
  if (current && environment === "live" && program.selfService && activeAt(program, await serverNow(tx)))
    return document(tx, program, termsId);
  if (userId && await verifiedPerson(tx, userId)) {
    const member = schema.workspaceMember;
    const [staff] = await tx.select({ id: member.id }).from(member).where(and(eq(member.workspaceId, workspaceId),
      eq(member.userId, userId), inArray(member.role, ["owner", "admin", "member"])));
    if (staff || await accepted(tx, userId, program, termsId)) return document(tx, program, termsId);
    if (current) {
      const [owned] = await tx.select({ id: p.code.id }).from(p.code).innerJoin(p.owner,
        and(eq(p.owner.projectId, p.code.projectId), eq(p.owner.participantId, p.code.participantId)))
        .where(and(eq(p.code.projectId, program.projectId), eq(p.code.programId, program.id),
          eq(p.owner.userId, userId), ownerProof)).limit(1);
      if (owned) return document(tx, program, termsId);
    }
  }
  fail("not_found", "Rules not found.");
}

async function available(tx: Transaction, code: string) {
  const [taken] = await tx.select({ key: p.codeKey.normalized }).from(p.codeKey).where(eq(p.codeKey.normalized, code));
  return !taken;
}

async function participation(tx: Transaction, userId: string, { programId }: PortalRequest<"participation">): Promise<PortalResponse<"participation">> {
  await requirePerson(tx, userId);
  const program = await liveProgram(tx, programId);
  const { projectId, name: programName } = program;
  const participantId = await ownerId(tx, projectId, userId);
  const codes = participantId ? await tx.select(codeFields).from(p.code).where(and(eq(p.code.projectId, projectId),
    eq(p.code.programId, programId), eq(p.code.participantId, participantId))).orderBy(...codeOrder) : [];
  const result = { projectId, programId, programName, codes };
  if (!activeAt(program, await serverNow(tx))) {
    if (codes.length) return { ...result, state: "joined" };
    fail("forbidden", "Enrollment is closed.");
  }
  if (!program.selfService && !codes.length) fail("forbidden", "Enrollment is closed.");
  if (codes.length && !settingsOf(settingsOf(program.config).selfService).termsId) return { ...result, state: "joined" };
  const termsId = await currentTermsId(tx, program);
  if (!termsId) fail("conflict", "Current rules are not published.");
  if (codes.length && await accepted(tx, userId, program, termsId)) return { ...result, state: "joined" };
  let suggestedCode: string | null = null;
  if (!codes.length) {
    for (const value of codeSuggestions()) {
      if (await available(tx, value)) { suggestedCode = value; break; }
    }
  }
  return { ...result, state: "join", rules: await document(tx, program, termsId), suggestedCode };
}

async function codeAvailability(tx: Transaction, userId: string, input: PortalRequest<"codeAvailability">) {
  await requirePerson(tx, userId);
  const code = requestedCode(input.code);
  if (!code) fail("invalid", "Invalid referral code.");
  const program = await liveProgram(tx, input.programId);
  if (!activeAt(program, await serverNow(tx))) fail("forbidden", "Enrollment is closed.");
  if (!program.selfService) {
    const id = await ownerId(tx, program.projectId, userId);
    const [own] = id ? await tx.select({ id: p.code.id }).from(p.code).where(and(eq(p.code.projectId, program.projectId),
      eq(p.code.programId, program.id), eq(p.code.participantId, id))).limit(1) : [];
    if (!own) fail("forbidden", "Enrollment is closed.");
  }
  if (!await currentTermsId(tx, program)) fail("conflict", "Current rules are not published.");
  return { code, available: await available(tx, code) };
}

// Follow the same participant → Project → program lock order as joinProgram.
async function allowActiveCode(tx: Transaction, userId: string, projectId: string, programId: string) {
  await lockLinkProject(tx, projectId);
  const program = await liveProgram(tx, programId, projectId);
  const termsId = await currentTermsId(tx, program);
  await requirePerson(tx, userId);
  if (!activeAt(program, await serverNow(tx))) fail("forbidden", "Program is inactive.");
  if (!termsId || !await accepted(tx, userId, program, termsId))
    fail("conflict", "Review and accept the current published terms.");
}

async function createCode(tx: Transaction, userId: string, input: PortalRequest<"createCode">) {
  const { programId } = input;
  const code = requestedCode(input.code);
  if (!code) fail("invalid", "Invalid referral code.");
  const [scope] = await tx.select({ projectId: p.program.projectId }).from(p.program).where(eq(p.program.id, programId));
  if (!scope) fail("not_found", "Partner program not found.");
  const { projectId } = scope;
  const participantId = await requireOwner(tx, userId, projectId, "not_found");
  await lockProgramParticipant(tx, projectId, participantId);
  await allowActiveCode(tx, userId, projectId, programId);
  const [existing] = await tx.select(codeFields).from(p.code).where(and(eq(p.code.projectId, projectId),
    eq(p.code.programId, programId), eq(p.code.participantId, participantId), eq(p.code.code, code)));
  if (existing) return existing;
  const { id: codeId } = await issueCode(tx, projectId, programId, participantId, code);
  return { codeId, code, isActive: true, programId };
}

async function setCodeActive(tx: Transaction, userId: string, { projectId, codeId, isActive }: PortalRequest<"setCodeActive">) {
  const participantId = await requireOwner(tx, userId, projectId, "not_found");
  await lockProgramParticipant(tx, projectId, participantId);
  const own = and(eq(p.code.projectId, projectId), eq(p.code.participantId, participantId), eq(p.code.id, codeId));
  const [row] = await tx.select({ programId: p.code.programId }).from(p.code).where(own);
  if (!row) fail("not_found", "Partner resource not found.");
  if (isActive) await allowActiveCode(tx, userId, projectId, row.programId);
  else await requirePerson(tx, userId);
  const [updated] = await tx.update(p.code).set(codeActivation(isActive))
    .where(and(own, eq(p.code.programId, row.programId))).returning(codeFields);
  if (!updated) fail("not_found", "Partner resource not found.");
  return updated;
}

async function join(tx: Transaction, userId: string, { programId, termsId, code }: PortalRequest<"join">) {
  const { codeId, participantId } = await joinProgram(tx, userId, programId, termsId, code);
  const [first] = await tx.select({ code: codeFields, mode: p.terms.mode, economics: p.terms.economics })
    .from(p.code).innerJoin(p.owner, and(eq(p.owner.projectId, p.code.projectId), eq(p.owner.participantId, p.code.participantId)))
    .innerJoin(p.terms, and(eq(p.terms.projectId, p.code.projectId), eq(p.terms.programId, p.code.programId), eq(p.terms.id, termsId)))
    .where(and(eq(p.code.id, codeId), eq(p.code.programId, programId), eq(p.code.participantId, participantId), eq(p.owner.userId, userId)));
  if (!first) throw new Error("Missing enrollment code.");
  // A direct POST may skip the invitation read. Reject inconsistent grants
  // inside the transaction so neither acceptance nor a code can be committed.
  if (first.mode === "offer") consentEconomics(first.mode, first.economics);
  return first.code;
}

function sessionOperation<S extends z.ZodType, A>(
  contract: S,
  work: (tx: Transaction, userId: string, input: z.output<S>) => Promise<A>,
  options?: Parameters<typeof credentialOperation>[3],
) {
  return (userId: string | null, input: unknown) => credentialOperation(contract, input, (tx, body) => {
    if (!userId) fail("forbidden", "Verified person required.");
    return work(tx, userId, body);
  }, options);
}

type Services = { [K in PortalOperation]: (userId: string | null, input: unknown) =>
  Effect.Effect<PortalResponse<K>, ReferralError, Database> };
const services: Services = {
  // Statement, categorized ledger and optional recipient must refer to the same snapshot.
  wallet: sessionOperation(contracts.wallet.request, ownerWallet, { isolationLevel: "repeatable read" }),
  commissions: sessionOperation(contracts.commissions.request, ownerCommissions),
  payouts: sessionOperation(contracts.payouts.request, ownerPayouts),
  requestPayout: sessionOperation(contracts.requestPayout.request, requestWithdrawal),
  rules: (userId, input) => credentialOperation(contracts.rules.request, input, (tx, body) => rules(tx, userId, body.termsId)),
  memberships: sessionOperation(contracts.memberships.request, memberships),
  summary: sessionOperation(contracts.summary.request, summary),
  participation: sessionOperation(contracts.participation.request, participation),
  join: sessionOperation(contracts.join.request, join),
  codeAvailability: sessionOperation(contracts.codeAvailability.request, codeAvailability),
  createCode: sessionOperation(contracts.createCode.request, createCode),
  setCodeActive: sessionOperation(contracts.setCodeActive.request, setCodeActive),
  // The HTTP codec has already decoded both UTC timestamps.
  codeStats: sessionOperation(contracts.codeStats.request.extend({ from: z.date(), to: z.date() }),
    (tx, userId, body) => codeStats(tx, userId, body.projectId, body.from, body.to)),
};

export function portalOperation<K extends PortalOperation>(userId: string | null, key: K, input: unknown):
  Effect.Effect<PortalResponse<K>, ReferralError, Database>;
export function portalOperation(userId: string | null, key: PortalOperation, input: unknown) {
  return services[key](userId, input);
}
