import { settlementSchema as s, type DBType } from "@refref/coredb";
import type { PartnerKey } from "@refref/types";
import type { TenantWorld } from "../../coredb/test/tenant-world.js";
import { offerFixture } from "./partner-offer-fixture.js";

export async function adjustmentFixture(db: DBType, world: TenantWorld, tag: string, admitted = true) {
  const f = await offerFixture(db, world, tag);
  const key: PartnerKey = { ...f.key, id: "adjuster", grant: { ...f.key.grant, actions: ["adjust"] } };
  const programId = f.scope.programId, projectId = f.scope.productId;
  if (admitted) await db.insert(s.adjustmentAdmission).values({ projectId, programId, version: 1,
    policy: "proportional", evidence: "all commissions including fixed" });
  const debit = { ...f.scope, externalOperationId: "bank:merchant:1", amountMinor: "300", orderId: "invoice",
    resourceType: "invoice", currency: "RUB", evidenceId: "debit-1", occurredAt: new Date().toISOString(), kind: "refund" };
  const other = { ...debit, externalOperationId: "bank:merchant:2", amountMinor: "200", evidenceId: "debit-2" };
  const restore = { ...other, externalOperationId: "bank:merchant:r", reversesExternalOperationId: other.externalOperationId,
    kind: "restoration", evidenceId: "credit-2" };
  return { ...f, adjuster: key, projectId, programId, debit, other, restore };
}
