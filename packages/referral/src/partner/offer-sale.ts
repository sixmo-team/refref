import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PartnerOfferRequest, PartnerOfferResponse } from "@refref/api-contracts/v1";
import { partnerSchema as p } from "@refref/coredb";
import { decimalToMinor, percentOfBigMinor } from "@refref/types";
import { and, eq } from "drizzle-orm";
import { fail, type Transaction } from "../service.js";
import { post } from "./commission.js";
import { insertPaidSale } from "./events.js";

/** A retry reconstructs the receipt from the original financial facts. No
 * live code lookup, re-pricing, new commissions or projection from balance. */
export async function paidSale(tx: Transaction, reservation: typeof p.reservation.$inferSelect,
  offer: PartnerOfferResponse<"resolve">, input: PartnerOfferRequest<"settle">, priorId?: string) {
  const { projectId, programId, buyerId, codeId, sourceNamespaceId, termsId, invoiceId } = reservation;
  const { referrerParticipantId, canonicalCode } = offer;
  const { currency, paidMinor, confirmedAt, customerExternalId } = input;
  if (!invoiceId || paidMinor === "0") fail("conflict", "Positive bound invoice required.");
  const amount = BigInt(paidMinor);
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
        eq(b.mode, "offer"), eq(b.currency, currency), eq(b.paidMinor, amount), eq(e.codeId, codeId),
        eq(r.externalId, customerExternalId), eq(r.referrerId, referrerParticipantId), eq(r.appliedCode, canonicalCode)));
    if (!prior || !isDeepStrictEqual(prior.event.metadata, metadata) || !isDeepStrictEqual(prior.event.ruleSnapshot, ruleSnapshot)
      || prior.event.occurredAt?.getTime() !== Date.parse(confirmedAt)) fail("conflict", "Unproven paid application.");
    event = prior.event;
  } else {
    event = await insertPaidSale(tx, { mode: "offer", projectId, programId, buyerId, sourceNamespaceId,
      purchaseId, orderId: invoiceId, paidMinor: amount, currency, firstPaidOnly: offer.firstPaidOnly,
      externalId: customerExternalId, referrerId: referrerParticipantId, codeId, appliedCode: canonicalCode,
      occurredAt: new Date(confirmedAt), metadata, ruleSnapshot });
  }
  const rows = await post(tx, event, rules.map(({ ruleId, config: { reward } }) => ({
    ruleId, participantId: referrerParticipantId, type: "cash", initialStatus: "pending_disbursal", currency,
    amountMinor: reward.unit === "fixed" ? BigInt(decimalToMinor(String(reward.amount))) :
      percentOfBigMinor(amount, String(reward.amount)), metadata: { schemaVersion: 1, termsId },
  })), !!priorId);
  const rewards = rules.map(({ ruleId, config }) => {
    const row = rows.get(ruleId)!;
    return { id: row.id, ruleId, participantId: row.participantId, type: "cash" as const,
      amountMinor: String(row.amountMinor), config, currency };
  });
  return { purchaseId, receipt: { eventId: event.id, referralId: event.referralId!, participantId: buyerId,
    referrerParticipantId, paidMinor, currency, rewards } };
}
