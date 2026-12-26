import { legacyProgramSchema } from "@refref/api-contracts/v1";
import { partnerSchema as partner } from "@refref/coredb";
import type { PartnerGrant, PartnerKey } from "@refref/types";
import { and, eq } from "drizzle-orm";
import { serverNow } from "../programs.js";
import { fail, transaction, type Transaction } from "../service.js";
import { activeAt, currentTermsId } from "./membership.js";
import { partnerKeyMember } from "./scope.js";

async function publishedProgram(tx: Transaction, projectId: string, programId: string) {
  const [program] = await tx.select().from(partner.program).where(and(
    eq(partner.program.projectId, projectId), eq(partner.program.id, programId),
  )).for("share");
  if (!program || program.mode === "offer" || !activeAt(program, await serverNow(tx))) return;
  // Active classic campaigns can predate publication. Never treat a disabled
  // or superseded publication as such a campaign.
  const config = program.config;
  const enrollment = config && typeof config === "object" && "selfService" in config
    ? config.selfService : undefined;
  if (program.selfService) {
    if (enrollment && typeof enrollment === "object" && "enabled" in enrollment && enrollment.enabled !== true) return;
    if (!(await currentTermsId(tx, program))) return;
  } else {
    if (program.mode !== "classic" || program.serverTracking || enrollment !== undefined) return;
    const [prior] = await tx.select({ id: partner.terms.id }).from(partner.terms).where(and(
      eq(partner.terms.projectId, projectId), eq(partner.terms.programId, programId),
    )).limit(1);
    if (prior) return;
  }
  return program;
}

export async function canIssuePartnerKey(tx: Transaction, userId: string, grant: PartnerGrant) {
  if (!(await partnerKeyMember(tx, userId, grant))) return false;
  if (grant.programId === null) return grant.actions.length === 1 && grant.actions[0] === "classic";
  if (!grant.actions.length || grant.actions.some(action => action !== "resolve" && action !== "purchase")) return false;
  const program = await publishedProgram(tx, grant.projectId, grant.programId);
  return program?.mode === "frozen" && program.serverTracking && program.approvedEconomics !== null;
}

/** A verified partner key is not a native API principal. Construct a
 * single-project principal only for this transaction's ownership checks. */
export function readPartnerProgram({ id, grant, issuedBy }: PartnerKey, programId: string) {
  const { workspaceId, environment, projectId } = grant;
  return transaction({ kind: "api_key", id, workspaceId, environment, projectIds: [projectId] }, projectId, async tx => {
    if (grant.programId !== null || grant.actions.length !== 1 || grant.actions[0] !== "classic" ||
        !(await partnerKeyMember(tx, issuedBy, grant))) fail("forbidden", "Partner key not allowed.");
    const program = await publishedProgram(tx, projectId, programId);
    if (!program) fail("not_found", "Program not found");
    const { templateId, name, status, startDate, endDate, config, createdAt, updatedAt } = program;
    return legacyProgramSchema.parse({
      id: program.id, productId: projectId, programTemplateId: templateId, name, status,
      startDate: startDate?.toISOString() ?? null, endDate: endDate?.toISOString() ?? null,
      config, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(),
    });
  });
}
