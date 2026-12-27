import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { partnerOfferAction, partnerOfferContracts as contracts, type PartnerOfferOperation as Operation,
  type PartnerOfferRequest as Request, type PartnerOfferResponse as Response } from "@refref/api-contracts/v1";
import { partnerSchema as p } from "@refref/coredb";
import type { Database } from "@refref/coredb/effect";
import type { PartnerKey } from "@refref/types";
import { and, eq, sql } from "drizzle-orm";
import type { Effect } from "effect";
import { lockParty } from "../participants.js";
import { serverNow } from "../programs.js";
import { apiSource, fail, parse, transaction, type Principal, type ReferralError, type Transaction } from "../service.js";
import { buyerFor } from "./checkout.js";
import { finishAdjustments } from "./adjustment-posting.js";
import { lockResource } from "./order.js";
import { hasOfferAccess, quote } from "./offer-access.js";
import { checkProof, endsAt } from "./offer-policy.js";
import { paidSale } from "./offer-sale.js";
import { partnerKeyMember } from "./scope.js";

const r = p.reservation;
const conflict = (): never => fail("conflict", "Reservation facts or transition differ; reconcile before retrying.");

async function reserve(tx: Transaction, actor: Principal, key: PartnerKey, request: Request<"reserve">) {
  const { productId: projectId, checkoutId, codeId, termsId, programId, customerExternalId } = request;
  // The key is also unique across buyers. Serialize before any creation; a
  // mismatched retry cannot create a new tenant or adopt a retired ID.
  const lock = JSON.stringify(["partner.checkout", projectId, checkoutId]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
  const [previous] = await tx.select().from(r).where(and(eq(r.projectId, projectId), eq(r.checkoutId, checkoutId)));
  if (previous) {
    if (!isDeepStrictEqual(previous.request, request)) return conflict();
    return { reservationId: previous.id, state: previous.phase, termsId };
  }
  if (!await hasOfferAccess(tx, key.grant)) fail("forbidden", "Offer intake not admitted.");
  const { buyer, policy } = await buyerFor(tx, actor, projectId, customerExternalId);
  if (policy.kind !== "group" || policy.ingress !== "partner") return conflict();
  const offer = await quote(tx, request);
  const reservationId = randomUUID();
  const { id: sourceNamespaceId } = await apiSource(tx, projectId);
  await tx.insert(r).values({ id: reservationId, phase: "reserved", projectId, programId, checkoutId, buyerId: buyer.id,
    sourceNamespaceId, codeId, termsId, request, offer });
  return { reservationId, state: "reserved", termsId };
}

async function transition(tx: Transaction, input: Request<"release" | "bind" | "settle" | "grant">) {
  const { productId: projectId, programId, reservationId } = input;
  const target = and(eq(r.projectId, projectId), eq(r.programId, programId), eq(r.id, reservationId));
  // The immutable party ID determines the lock, not the current H session.
  const [party] = await tx.select({ buyerId: r.buyerId }).from(r).where(target);
  if (!party) fail("not_found", "Reservation not found.");
  await lockParty(tx, projectId, party.buyerId, "no key update");
  const [row] = await tx.select().from(r).where(target).for("update");
  if (!row) fail("not_found", "Reservation not found.");
  const original = contracts.reserve.request.parse(row.request);
  if (original.customerExternalId !== input.customerExternalId) return conflict();
  const offer = contracts.resolve.response.parse(row.offer);
  const now = await serverNow(tx);
  if ("closureEvidenceId" in input) {
    const proof = checkProof(row.phase, "release", row.closure, input);
    if (proof === "conflict" || Date.parse(input.closedAt) > now.getTime()) return conflict();
    if (proof === "apply") {
      if (Date.parse(input.closedAt) < row.createdAt.getTime()) return conflict();
      if (row.invoiceId) await lockResource(tx, projectId, row.sourceNamespaceId, "invoice", row.invoiceId);
      await tx.update(r).set({ phase: "released", closure: input, updatedAt: now }).where(target);
      if (row.invoiceId) await finishAdjustments(tx, { productId: projectId, sourceNamespaceId: row.sourceNamespaceId,
        resourceType: "invoice", orderId: row.invoiceId });
    }
    return { reservationId, state: "released" };
  }
  if ("invoiceId" in input) {
    const proof = checkProof(row.phase, "bind", row.binding, input);
    if (proof === "conflict" || original.periodStart !== input.periodStart ||
      (offer.accessGrant && (input.agreedMinor !== "0" ||
        new Date(input.periodEnd).toISOString() !== endsAt(input.periodStart, offer.accessGrant.benefitTerm)))) return conflict();
    if (proof === "apply") await tx.update(r).set({ phase: "bound", binding: input, invoiceId: input.invoiceId, updatedAt: now }).where(target);
    return { reservationId, invoiceId: input.invoiceId, state: proof === "apply" ? "bound" : row.phase };
  }
  const a = p.application;
  const [prior] = await tx.select().from(a).where(and(eq(a.projectId, projectId), eq(a.reservationId, reservationId)));
  const proof = checkProof(row.phase, "assignmentId" in input ? "grant" : "settle", prior?.proof, input);
  if (proof === "conflict") return conflict();
  const id = prior?.id ?? randomUUID();
  const receipt = { reservationId, applicationId: id, duplicate: !!prior };
  if ("assignmentId" in input) {
    const terms = offer.accessGrant;
    if (!terms || input.closedPlanRef !== terms.closedPlanRef || input.startsAt !== original.periodStart ||
      new Date(input.endsAt).toISOString() !== endsAt(input.startsAt, terms.benefitTerm) ||
      (!prior && Date.parse(input.endsAt) <= now.getTime())) return conflict();
    if (!prior) await tx.insert(a).values({ id, projectId, reservationId, kind: "grant", assignmentId: input.assignmentId, proof: input });
    return { ...receipt, assignmentId: input.assignmentId, kind: "grant", purchase: null };
  }
  if (!row.binding || row.invoiceId !== input.orderId || (offer.accessGrant && input.kind !== "zero")) return conflict();
  const binding = contracts.bind.request.parse(row.binding);
  if (binding.agreedMinor !== input.paidMinor || binding.currency !== input.currency ||
    (!prior && (Date.parse(input.confirmedAt) > now.getTime() || Date.parse(input.confirmedAt) < row.createdAt.getTime()))) return conflict();
  if (prior && (prior.kind !== input.kind || (input.kind === "paid" && !prior.purchaseId))) return conflict();
  if (!prior) await lockResource(tx, projectId, row.sourceNamespaceId, "invoice", input.orderId);
  const sale = input.kind === "paid" ? await paidSale(tx, row, offer, input, prior?.purchaseId ?? undefined) : null;
  // The application trigger transfers ownership of a zero invoice and
  // consumes the reservation in this transaction. No event for zero/grant.
  if (!prior) await tx.insert(a).values({ id, projectId, reservationId, kind: input.kind, invoiceId: input.orderId,
    proof: input, purchaseId: sale?.purchaseId ?? null });
  if (!prior) await finishAdjustments(tx, { productId: projectId, sourceNamespaceId: row.sourceNamespaceId,
    resourceType: "invoice", orderId: input.orderId });
  return { ...receipt, orderId: input.orderId, codeId: row.codeId, termsId: row.termsId, kind: input.kind, purchase: sale?.receipt ?? null };
}

export function partnerOffer<T extends Operation>(key: PartnerKey, operation: T, raw: unknown):
  Effect.Effect<Response<T>, ReferralError, Database> {
  const { environment, workspaceId, projectId, programId, actions } = key.grant;
  const actor: Principal = { id: key.id, kind: "api_key", environment, workspaceId, projectIds: [projectId] };
  return transaction(actor, projectId, async tx => {
    if (!programId || !actions.includes(partnerOfferAction(operation)) ||
      actions.includes("purchase") || actions.includes("classic") || !await partnerKeyMember(tx, key.issuedBy, key.grant))
      fail("forbidden", "Dedicated offer grant required.");
    const input = parse(contracts[operation].request, raw);
    if (input.productId !== projectId || input.programId !== programId) fail("forbidden", "Unexpected offer scope.");
    let receipt: unknown;
    if ("code" in input) {
      if (!await hasOfferAccess(tx, key.grant)) fail("forbidden", "Offer intake not admitted.");
      receipt = await quote(tx, input);
    } else if ("checkoutId" in input) receipt = await reserve(tx, actor, key, input);
    else receipt = await transition(tx, input);
    return contracts[operation].response.parse(receipt) as Response<T>;
  });
}
