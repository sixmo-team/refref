import { isDeepStrictEqual } from "node:util";
import { partnerOfferResolution, partnerOfferTerms, type PartnerOfferRequest } from "@refref/api-contracts/v1";
import { partnerSchema as p } from "@refref/coredb";
import type { PartnerGrant } from "@refref/types";
import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { participantByRef } from "../participants.js";
import { serverNow } from "../programs.js";
import { fail, type Transaction } from "../service.js";
import { readProgram } from "./admission.js";
import { activeAt, currentTermsId, partnerEffectiveRules, partnerTermsFingerprint, requireOwner } from "./membership.js";
import { canReserve, eligibleAt } from "./offer-policy.js";
import { matchingApproval } from "./program-policy.js";
import { checkBuyer } from "./resolve.js";

// A frozen checkout key never gains offer powers through a mode change.
// Closing intake does not revoke a replacement key for outstanding facts.
export async function hasOfferAccess(tx: Transaction, grant: PartnerGrant) {
  const { projectId, programId, actions } = grant;
  if (!programId || actions.some(a => a === "resolve" || a === "purchase" || a === "classic" ||
    a === "adjust" || a === "landing:read")) return false;
  const { offerAdmission: a, program: g, projectPolicy: policy } = p;
  const newOffer = actions.includes("reserve") || actions.includes("offer:resolve");
  const [approval] = await tx.select({ id: a.termsId }).from(a)
    .innerJoin(g, and(eq(g.projectId, a.projectId), eq(g.id, a.programId)))
    .innerJoin(policy, eq(policy.projectId, a.projectId))
    .where(and(eq(a.projectId, projectId), eq(a.programId, programId), eq(policy.customerKind, "group"),
      eq(policy.ingress, "partner"), newOffer ? and(eq(a.enabled, true), eq(g.mode, "offer"), eq(g.status, "active"),
        eq(g.serverTracking, true), sql`${g.config}#>>'{selfService,termsId}'=${a.termsId}`) : undefined)).limit(1);
  return !!approval;
}

// The caller of reserve holds the group party lock through insertion. Reuse
// after a refund, code changes or ownership changes is still use. The F order
// evidence includes already accepted checkouts not yet delivered by H.
// An anonymous V1 order with unknown transport can contradict a clean
// history, but its metadata cannot establish payment or code ownership.
async function usage(tx: Transaction, projectId: string, externalId: string, codeId: string) {
  const [facts] = await tx.execute<{ used: boolean; paid: boolean; pending: boolean; pendingFirst: boolean }>(sql`
    WITH buyer AS (SELECT participant_id FROM ${p.identity} WHERE project_id=${projectId}
      AND origin='tenant' AND external_id=${externalId}),
    orders AS (SELECT e.code_id, b.buyer_id IS NULL AND e.transport='unknown' AS unresolved
      FROM ${p.purchase} b JOIN ${p.event} e ON e.project_id=b.project_id AND e.id=b.event_id
      WHERE b.project_id=${projectId} AND (b.buyer_id IN (SELECT participant_id FROM buyer)
        OR (b.buyer_id IS NULL AND b.mode='classic' AND e.transport IN ('api','unknown')
          AND e.metadata#>'{customData,userId}'=to_jsonb(${externalId}::text)))
        AND (b.paid_minor>0 OR (b.mode='classic' AND (e.metadata->>'orderAmount')::numeric>0))),
    held AS (SELECT code_id,phase,offer FROM ${p.reservation} WHERE project_id=${projectId} AND phase<>'released'
      AND buyer_id IN (SELECT participant_id FROM buyer)),
    outstanding AS (SELECT snapshot FROM ${p.orderEvidence} e WHERE e.project_id=${projectId} AND e.external_id=${externalId}
      AND NOT EXISTS (SELECT FROM ${p.purchase} b WHERE b.project_id=e.project_id AND b.resource_type='order'
        AND b.external_resource_id=e.order_id))
    SELECT (EXISTS (SELECT FROM held WHERE code_id=${codeId})
      OR EXISTS (SELECT FROM orders WHERE NOT unresolved AND code_id=${codeId})
      OR EXISTS (SELECT FROM outstanding WHERE snapshot#>>'{attribution,codeId}'=${codeId})) AS used,
      EXISTS (SELECT FROM orders WHERE NOT unresolved) AS paid,
      (EXISTS (SELECT FROM held WHERE phase<>'consumed') OR EXISTS (SELECT FROM outstanding)
        OR EXISTS (SELECT FROM orders WHERE unresolved)) AS pending,
      (EXISTS (SELECT FROM held WHERE phase<>'consumed' AND offer->>'firstPaidOnly'='true') OR
        EXISTS (SELECT FROM outstanding WHERE snapshot->>'firstPaidOnly'='true')) AS "pendingFirst"`);
  if (!facts) fail("conflict", "Cannot establish buyer history.");
  return facts;
}

const offerCode = alias(p.code, "offer_code");

export async function quote(tx: Transaction, request: PartnerOfferRequest<"resolve" | "reserve">) {
  const { productId: projectId, programId, customerExternalId } = request;
  const program = await readProgram(tx, projectId, programId, "share");
  const now = await serverNow(tx);
  if (program.mode !== "offer" || !program.serverTracking || !activeAt(program, now) ||
    !activeAt(program, new Date(request.applyAt)) || !activeAt(program, new Date(request.periodStart)))
    fail("conflict", "Inactive offer.");
  const { owner: o, acceptance: a, offerAdmission: adm } = p;
  const c = offerCode;
  const termsId = await currentTermsId(tx, program);
  if (!termsId || ("termsId" in request && request.termsId !== termsId)) fail("conflict", "Offer terms changed.");
  const [code] = await tx.select({ id: c.id, code: c.code, participantId: c.participantId, userId: o.userId }).from(c)
    .innerJoin(o, and(eq(o.projectId, c.projectId), eq(o.participantId, c.participantId)))
    .innerJoin(a, and(eq(a.projectId, c.projectId), eq(a.programId, programId), eq(a.participantId, c.participantId),
      eq(a.userId, o.userId), eq(a.termsId, termsId)))
    .innerJoin(adm, and(eq(adm.projectId, a.projectId), eq(adm.programId, programId), eq(adm.termsId, termsId), eq(adm.enabled, true)))
    .where(and(eq(c.projectId, projectId), eq(c.programId, programId), eq(c.isActive, true),
      "code" in request ? eq(c.code, request.code) : eq(c.id, request.codeId))).for("share", { of: c });
  if (!code) fail("conflict", "Offer or acceptance not active.");
  await requireOwner(tx, code.userId, projectId);
  const person = await participantByRef(tx, projectId, { kind: "individual", externalId: customerExternalId });
  if (person?.id === code.participantId) fail("conflict", "Self-referral is not eligible.");
  const reviewed = partnerOfferTerms.safeParse(program.approvedEconomics);
  const rules = await partnerEffectiveRules(tx, projectId, programId);
  if (!reviewed.success || !await matchingApproval(tx, program, partnerTermsFingerprint(program, rules)))
    fail("conflict", "Offer requires an approved economic version.");
  const result = partnerOfferResolution.safeParse({ ...reviewed.data, codeId: code.id, canonicalCode: code.code,
    referrerParticipantId: code.participantId, termsId });
  const accepted = reviewed.data.commission?.rules ?? [];
  if (!result.success || !eligibleAt(reviewed.data, request, now.getTime()) || accepted.length !== rules.length ||
    rules.some(rule => !accepted.some(item => item.ruleId === rule.id && item.priority === (rule.priority ?? 0)
      && isDeepStrictEqual(item.config, rule.config)))) fail("conflict", "Offer no longer applicable.");
  const { firstPaidOnly } = result.data;
  await checkBuyer(tx, projectId, customerExternalId, code.participantId, "group", "partner", firstPaidOnly);
  if (!canReserve(firstPaidOnly, "paidHistory" in request ? request.paidHistory : "none",
    await usage(tx, projectId, customerExternalId, code.id))) fail("conflict", "Benefit not available for this buyer.");
  return result.data;
}
