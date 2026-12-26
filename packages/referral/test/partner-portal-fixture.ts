import { partnerSchema as p, type DBType } from "@refref/coredb";
import { eq } from "drizzle-orm";
import type { TenantProject } from "../../coredb/test/tenant-world.js";
import { partnerTermsFingerprint } from "../src/partner/membership.js";
import type { Transaction } from "../src/service.js";

/** An already reviewed publication, independent of Console's publishing API. */
export async function publishFixture(db: DBType, projectId: string, programId: string, actor: string, templateId = "single-sided") {
  const termsId = `${programId}-terms`;
  const rules = [70, 30].map((amountMinor, index) => ({
    id: `${programId}-rule-${index}`, priority: index, type: "cash", origin: "template" as const,
    config: { amountMinor, evidence: "private-review" },
  }));
  const economics = { calculationVersion: 1, currency: "RUB", basis: "payable_amount", validityDays: 30, actorId: actor };
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const [program] = await db.insert(p.program).values({
    id: programId, projectId, templateId, name: "Readers", status: "active", mode: "frozen",
    config: { selfService: { termsId } }, selfService: true, serverTracking: true,
    approvedBy: actor, approvedAt: new Date(), approvedEconomics: economics,
  }).returning();
  if (!program) throw new Error("Missing test program");
  await db.insert(p.rule).values(rules.map(rule => ({ ...rule, name: rule.id, projectId, programId, isActive: true })));
  const publication = {
    projectId, programId, mode: program.mode, version: 1, publishedBy: actor,
    fingerprint: partnerTermsFingerprint(program, rules), economics, effectiveRules: rules,
  };
  await db.insert(p.programReview).values({ projectId, programId, version: 1, approvedBy: actor,
    approvedAt: program.approvedAt!, digest: publication.fingerprint, economics, effectiveRules: rules,
    rewardConfig: {}, confirmation: { source: "reviewed historical terms", termsId } });
  await db.insert(p.terms).values({ ...publication, id: termsId,
    createdAt: new Date("2024-01-01T00:00:00Z"), body: "Initial terms. ".repeat(20) });
  const nextId = `${termsId}-new`;
  return {
    termsId, nextId,
    async replace(tx: Transaction) {
      await tx.update(p.program).set({ selfService: false, revision: 2, config: { selfService: { termsId: nextId } } })
        .where(eq(p.program.id, programId));
      await tx.insert(p.terms).values({ ...publication, id: nextId,
        createdAt: new Date("2025-01-01T00:00:00Z"), body: "Revised terms. ".repeat(20) });
    },
  };
}

export const from = new Date("2024-01-01T00:00:00.000Z");
export const to = new Date("2025-01-01T00:00:00.000Z");

/** Use the event/payment/commission constraints together, including the deferred set check. */
export async function portalSales(db: DBType, project: TenantProject, codeId: string) {
  const { projectId, programId, sourceNamespaceId, refereeExternalId, refereeParticipantId: buyerId } = project;
  const [owner] = await db.select().from(p.code).where(eq(p.code.id, codeId));
  if (!owner) throw new Error("Missing test code");
  const { code, participantId } = owner;
  const referralId = `ref-${codeId}`;
  await db.insert(p.referral).values({ id: referralId, projectId, programId, codeId, appliedCode: code,
    referrerId: participantId, externalId: refereeExternalId, email: "buyer@example.test" });
  await db.insert(p.eventDefinition).values({ id: "order", type: "purchase", name: "Order" }).onConflictDoNothing();
  async function purchase(key: string, occurredAt: Date, amount: number,
    rewards: [string, number, boolean?][] = [], currency = "RUB", mode: "classic" | "frozen" = "frozen",
    outcome: "processed" | "unknown" = "processed") {
    const eventId = `${codeId}-${key}`;
    const orderId = `order-${eventId}`;
    const rules = rewards.map((_, index) => ({ ruleId: `${programId}-rule-${index}` }));
    const metadata = mode === "classic" ? { orderId, orderAmount: amount, currency } : {
      schemaVersion: 2, source: "api", orderId, currency, orderAmountMinor: amount,
      referralSnapshot: {
        schemaVersion: 1, calculationVersion: 1, firstPaidOnly: false,
        attribution: { productId: projectId, programId, codeId, codeValue: code, referrerParticipantId: participantId },
        commission: { rules, basis: rules.length ? "payable_amount" : null },
        pricing: { currency, baseAmountMinor: amount, discountAmountMinor: 0, payableAmountMinor: amount },
      },
    };
    await db.transaction(async tx => {
      await tx.insert(p.event).values({ id: eventId, projectId, programId, participantId: buyerId, referralId, codeId,
        definitionId: "order", profile: "partner", transport: "api", status: "processed", outcome,
        mode, businessKey: orderId, occurredAt, metadata, ruleSnapshot: { revision: 1, rules: [] } });
      await tx.insert(p.purchase).values({ id: eventId, projectId, programId, buyerId, sourceNamespaceId, mode,
        eventId, resourceType: "order", externalResourceId: orderId, paidMinor: BigInt(amount), currency });
      for (const [index, [initialStatus, minor, paid]] of rewards.entries()) {
        await tx.insert(p.commission).values({ id: `${eventId}-${index}`, projectId, programId, participantId,
          ruleId: rules[index]!.ruleId, eventId, type: "cash", currency, amountMinor: BigInt(minor), initialStatus,
          disbursedAt: paid ? to : null, metadata: { recipient: "private-recipient" } });
      }
    });
  }
  await purchase("before", new Date(from.getTime() - 1), 111);
  await purchase("start", from, 1000, [["approved", 70], ["pending_disbursal", 30]]);
  await purchase("end", to, 222);
  await purchase("classic", from, 333, [], "RUB", "classic");
  await purchase("unproven", from, 444, [], "RUB", "frozen", "unknown");
  await purchase("usd", new Date(to.getTime() - 1), 9_007_199_254_740_991,
    [["rejected", 25], ["approved", 40, true]], "USD");
  await purchase("no-commission", from, 2, [], "USD");
}
