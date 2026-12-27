import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PartnerOfferRequest, PartnerOfferResponse } from "@refref/api-contracts/v1";
import { partnerSchema as p } from "@refref/coredb";
import { decimalToMinor, percentOfBigMinor } from "@refref/types";
import { and, eq } from "drizzle-orm";
import { fail, type Transaction } from "../service.js";
import { post } from "./commission.js";
import { definitionId } from "./events.js";

/** A retry reconstructs the receipt from the original financial facts. No
 * live code lookup, re-pricing, new commissions or projection from balance. */
export async function paidSale(tx: Transaction, reservation: typeof p.reservation.$inferSelect,
  offer: PartnerOfferResponse<"resolve">, input: PartnerOfferRequest<"settle">, priorId?: string) {
  const { projectId, programId, buyerId, codeId, sourceNamespaceId, termsId, invoiceId } = reservation;
  const { referrerParticipantId, canonicalCode } = offer;
  const { currency, paidMinor, confirmedAt, customerExternalId } = input;
  if (!invoiceId || paidMinor === "0") fail("conflict", "Positive bound invoice required.");
  const scope = { projectId, programId };
  const rules = offer.commission?.rules ?? [];
  const metadata = { schemaVersion: 3, source: "api", reservationId: reservation.id, termsId, invoiceId, paidMinor, currency };
  const ruleSnapshot = { rules };
  const purchaseId = priorId ?? randomUUID();
  let event: typeof p.event.$inferSelect;
  if (priorId) {
    const { purchase: b, event: e, referral: r } = p;
    const [prior] = await tx.select({ event: e }).from(b)
      .innerJoin(e, and(eq(e.projectId, b.projectId), eq(e.id, b.eventId)))
      .innerJoin(r, and(eq(r.projectId, e.projectId), eq(r.id, e.referralId)))
      .where(and(eq(b.projectId, projectId), eq(b.id, priorId), eq(b.sourceNamespaceId, sourceNamespaceId),
        eq(b.programId, programId), eq(b.buyerId, buyerId), eq(b.resourceType, "invoice"), eq(b.externalResourceId, invoiceId),
        eq(b.mode, "offer"), eq(b.currency, currency), eq(b.paidMinor, BigInt(paidMinor)), eq(e.codeId, codeId),
        eq(r.externalId, customerExternalId), eq(r.referrerId, referrerParticipantId), eq(r.appliedCode, canonicalCode)));
    if (!prior || !isDeepStrictEqual(prior.event.metadata, metadata) || !isDeepStrictEqual(prior.event.ruleSnapshot, ruleSnapshot)
      || prior.event.occurredAt?.getTime() !== Date.parse(confirmedAt)) fail("conflict", "Unproven paid application.");
    event = prior.event;
  } else {
    const referralId = randomUUID();
    const eventId = randomUUID();
    const definition = await definitionId(tx, projectId, "purchase");
    await tx.insert(p.referral).values({ ...scope, id: referralId, externalId: customerExternalId,
      referrerId: referrerParticipantId, codeId, appliedCode: canonicalCode });
    const [created] = await tx.insert(p.event).values({ ...scope, id: eventId, participantId: buyerId, codeId, referralId,
      definitionId: definition, mode: "offer", profile: "partner", transport: "api", status: "processed", outcome: "processed",
      occurredAt: new Date(confirmedAt), businessKey: invoiceId, metadata, ruleSnapshot }).returning();
    if (!created) throw new Error("Missing accepted sale");
    event = created;
    await tx.insert(p.purchase).values({ ...scope, id: purchaseId, mode: "offer", sourceNamespaceId, eventId, buyerId,
      resourceType: "invoice", externalResourceId: invoiceId, paidMinor: BigInt(paidMinor), currency, firstPaidOnly: offer.firstPaidOnly });
    if (offer.firstPaidOnly) await tx.insert(p.firstClaim).values({ projectId, buyerId, eventId });
  }
  const rows = await post(tx, event, rules.map(({ ruleId, config: { reward } }) => ({
    ruleId, participantId: referrerParticipantId, type: "cash", initialStatus: "pending_disbursal", currency,
    amountMinor: reward.unit === "fixed" ? BigInt(decimalToMinor(String(reward.amount))) :
      percentOfBigMinor(BigInt(paidMinor), String(reward.amount)), metadata: { schemaVersion: 1, termsId },
  })), !!priorId);
  const rewards = rules.map(({ ruleId, config }) => {
    const row = rows.get(ruleId)!;
    return { id: row.id, ruleId, participantId: row.participantId, type: "cash" as const,
      amountMinor: String(row.amountMinor), config, currency };
  });
  return { purchaseId, receipt: { eventId: event.id, referralId: event.referralId!, participantId: buyerId,
    referrerParticipantId, paidMinor, currency, rewards } };
}
