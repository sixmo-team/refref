import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Both the private TLS runner and loopback deployment exercise the same API.
export async function intakeSale(stand, { project, console, api }, webhook) {
  const projectId = project.id;
  const program = await console("/programs", { name: "Local loyalty", landingPageUrl: `${stand.origins.app}/`, kind: "loyalty",
    rules: [{ name: "Welcome", eventType: "signup", beneficiaryRole: "subject", purpose: "primary",
      terms: { benefitKind: "credit", calculation: "fixed", currency: "USD", currencyExponent: 2,
        fixedAmountMinor: "500", durationMode: "once", changeNote: "Welcome" } }] });
  const programId = program.id;
  await console(`/programs/${programId}/delivery-settings`, { creditMethod: webhook ? "operator" : "manual" }, { method: "PUT" });
  const endpoint = webhook && await console("/webhooks", { url: stand.webhookOrigin + "/events", eventTypes: ["reward.earned"], fulfillmentMode: "explicit" });
  assert.equal((await console(`/programs/${programId}/publish`, {})).status, "active");
  const participant = { kind: "individual", externalId: randomUUID() };
  await api("enrollments", { participant, programId, projectId });
  const first = { projectId, type: "signup", sourceEventId: randomUUID(), participant, actor: participant };
  const fact = await api("track/events", first);
  assert.ok(fact.success && fact.eventId);
  const order = { projectId, participant, actor: participant, type: "purchase", purchase: { resourceType: "invoice",
    externalResourceId: randomUUID(), paidAt: new Date().toISOString(), currency: "USD", currencyExponent: 2,
    paidAmountMinor: "600", taxMinor: "100", commissionableAmountMinor: "500" } };
  const payment = await api("track/events", order);
  assert.ok(payment.success && payment.eventId !== fact.eventId);
  return { programId, endpoint, first, fact, order, payment };
}
