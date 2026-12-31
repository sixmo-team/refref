import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import type { PartnerKey } from "@refref/types";
import type { TenantWorld } from "../../coredb/test/tenant-world.js";
import { createWorkspaceProject } from "../../coredb/test/tenant-world.js";
import { joinProgram, partnerTermsFingerprint } from "../src/partner/membership.js";

// Only the disposable cluster's operator connection can admit a version.
export async function offerFixture(db: DBType, world: TenantWorld, tag: string, firstPaidOnly = false,
  benefit: "both" | "discount" | "commission" | "grant" = "both") {
  const { workspaceId, projectId } = await createWorkspaceProject(db.$client, tag);
  const issuer = world.users.adminA.userId;
  const programId = `${tag}-offer`, termsId = `${tag}-terms`;
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: issuer, role: "admin" });
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "group" });
  const rules = benefit === "grant" || benefit === "discount" ? [] : [10, 5].map((amount, priority) => ({
    id: `${tag}-rule-${priority}`, priority, type: "cash", origin: "template" as const,
    config: { schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer", conditions: { firstPaidOnly },
      reward: { type: "cash", amount, unit: "percent", currency: "RUB" } },
  }));
  const economics = { validFrom: null, validUntil: null, eligiblePlans: ["p1"], minMinor: null, combine: "exclude",
    usage: "oncePerTenantCode", firstPaidOnly, buyerOffer: benefit === "both" || benefit === "discount",
    accessGrant: benefit === "grant" ? { closedPlanRef: "closed", benefitTerm: "P1M" } : null,
    commission: rules.length ? { basis: "payable_amount", rules: rules.map(({ id: ruleId, priority, config }) => ({ ruleId, priority, config })) } : null };
  const [program] = await db.insert(p.program).values({ projectId, id: programId, name: "Admitted", templateId: "single-sided",
    mode: "offer", status: "active", serverTracking: true, selfService: true, config: { selfService: { termsId } },
    approvedBy: issuer, approvedAt: new Date(), approvedEconomics: economics }).returning();
  if (!program) throw new Error("Missing test program");
  if (rules.length) await db.insert(p.rule).values(rules.map(row => ({ ...row, name: row.id, projectId, programId, isActive: true })));
  const fingerprint = partnerTermsFingerprint(program, rules);
  const publication = { programId, projectId, economics, effectiveRules: rules, version: program.version };
  await db.insert(p.programReview).values({ ...publication, approvedBy: issuer, approvedAt: program.approvedAt!, digest: fingerprint,
    rewardConfig: {}, confirmation: { source: "disposable review" } });
  await db.insert(p.terms).values({ ...publication, mode: "offer", id: termsId, fingerprint, publishedBy: issuer,
    body: "Confirmed terms for the disposable cluster. ".repeat(8) });
  await db.insert(p.offerAdmission).values({ projectId, programId, termsId, enabled: true, evidence: "disposable-approval" });
  const join = (name: "memberA" | "ownerA", value: string) => db.transaction(tx =>
    joinProgram(tx, world.users[name].userId, programId, termsId, value));
  const a = await join("memberA", `${tag}alpha`);
  const b = await join("ownerA", `${tag}bravo`);
  const key: PartnerKey = { id: "h-offer", issuedBy: issuer, grant: { projectId, workspaceId, environment: "live", programId,
    actions: ["offer:resolve", "reserve", "bind", "settle", "release"] } };
  const scope = { productId: projectId, programId, customerExternalId: `${tag}-tenant` };
  const applyAt = new Date().toISOString();
  const preview = { ...scope, applyAt, periodStart: applyAt, planVersion: "p1" };
  const request = { ...preview, checkoutId: "checkout", codeId: a.codeId, termsId, consentId: "consent",
    paidHistory: "none", historyEvidenceId: "all-providers" };
  const bind = (reservationId: string, agreedMinor: string, invoiceId = "invoice") => ({ ...scope, reservationId, invoiceId,
    periodStart: applyAt, periodEnd: new Date(Date.parse(applyAt) + 86_400_000).toISOString(), currency: "RUB", agreedMinor });
  const settle = (reservationId: string, paidMinor: string, orderId = "invoice") => ({ ...scope, reservationId, orderId,
    paidMinor, currency: "RUB", kind: paidMinor === "0" ? "zero" : "paid", confirmedAt: new Date().toISOString(), evidenceId: "bank" });
  const release = (reservationId: string) => ({ ...scope, reservationId, closureEvidenceId: "confirmed-final",
    closedAt: new Date().toISOString(), unpaid: true, noLiveLink: true, noLiveBenefit: true, noPayableInvoice: true });
  return { a, b, key, scope, request, resolve: { ...preview, code: `${tag}alpha` }, bind, settle, release };
}
