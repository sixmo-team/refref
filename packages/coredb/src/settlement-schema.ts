import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, foreignKey, integer, jsonb, primaryKey, text, timestamp, unique, uniqueIndex,
} from "drizzle-orm/pg-core";
import { owner, partner, program, programReview, purchase } from "./partner-schema.js";
import { sourceNamespace, user } from "./schema.js";

const minor = (name: string) => bigint(name, { mode: "bigint" });
const instant = (name: string) => timestamp(name, { withTimezone: true });
const recorded = (name: string) => instant(name).notNull().default(sql`date_trunc('milliseconds',clock_timestamp())`);
const person = (name: string) => text(name).references(() => user.id, { onDelete: "restrict" });
const account = () => ({ projectId: text("project_id").notNull(), participantId: text("participant_id").notNull() });
const currencies = ["USD", "GBP", "EUR", "RUB"] as const;
const statuses = ["pending_disbursal", "approved", "rejected", "disbursed"] as const;
const payoutStates = ["requested", "processing", "rejected", "completed"] as const;

// The composite targets on the earlier commission table are added alongside
// these FKs in 0004's SQL, without changing the historical calculation schema.
export const commissionDecision = partner.table("commission_decision", {
  ...account(), commissionId: text("commission_id").notNull(), currency: text("currency"),
  sequence: integer("sequence").notNull().default(1), status: text("status", { enum: statuses }).notNull(),
  actorId: person("actor_id").notNull(), createdAt: recorded("created_at"),
}, t => [
  primaryKey({ columns: [t.projectId, t.commissionId, t.sequence] }),
  check("decision_shape", sql`${t.sequence}>0 AND ${t.status} IN ('pending_disbursal','approved','rejected','disbursed')`),
]);

export const adjustmentAdmission = partner.table("adjustment_admission", {
  projectId: text("project_id").notNull(), programId: text("program_id").notNull(), version: integer("version").notNull(),
  policy: text("policy", { enum: ["proportional"] }).notNull(), evidence: text("evidence").notNull(),
  allowSetoff: boolean("allow_setoff").notNull().default(false),
}, t => [
  primaryKey({ columns: [t.projectId, t.programId, t.version] }),
  foreignKey({ name: "adjustment_review_fk", columns: [t.projectId, t.programId, t.version],
    foreignColumns: [programReview.projectId, programReview.programId, programReview.version] }).onDelete("restrict"),
  check("adjustment_policy", sql`${t.policy}='proportional' AND ${t.evidence} ~ '[^[:space:]]'`),
]);

export const adjustment = partner.table("adjustment", {
  id: text("id").primaryKey(), projectId: text("project_id").notNull(), programId: text("program_id").notNull(),
  sourceNamespaceId: text("source_namespace_id").notNull(), resourceType: text("resource_type", { enum: ["invoice", "order"] }).notNull(),
  orderId: text("order_id").notNull(), customerExternalId: text("customer_external_id").notNull(),
  currency: text("currency", { enum: currencies }).notNull(), externalOperationId: text("external_operation_id").notNull(),
  kind: text("kind", { enum: ["refund", "dispute_loss", "cancellation", "restoration"] }).notNull(),
  amountMinor: minor("amount_minor").notNull(), occurredAt: instant("occurred_at").notNull(), evidenceId: text("evidence_id").notNull(),
  reversesExternalOperationId: text("reverses_external_operation_id"),
  state: text("state", { enum: ["pending", "applied", "review"] }).notNull(), reason: text("reason"),
  receiptSequence: integer("receipt_sequence").notNull().default(1),
  purchaseId: text("purchase_id"), version: integer("version"), applicationSequence: integer("application_sequence"),
  policy: text("policy", { enum: ["proportional"] }), roundingPolicy: text("rounding_policy", { enum: ["half_up"] }),
  originalPaidMinor: minor("original_paid_minor"), remainingPaidMinor: minor("remaining_paid_minor"),
  createdAt: recorded("created_at"), appliedAt: instant("applied_at"),
}, t => [
  unique("adjustment_fact").on(t.projectId, t.sourceNamespaceId, t.externalOperationId),
  unique("adjustment_sequence").on(t.projectId, t.purchaseId, t.applicationSequence),
  unique("adjustment_currency").on(t.projectId, t.id, t.currency),
  unique("adjustment_resource").on(t.projectId, t.sourceNamespaceId, t.resourceType, t.orderId, t.receiptSequence),
  foreignKey({ name: "adjustment_source_fk", columns: [t.projectId, t.sourceNamespaceId],
    foreignColumns: [sourceNamespace.projectId, sourceNamespace.id] }).onDelete("restrict"),
  foreignKey({ name: "adjustment_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  foreignKey({ name: "adjustment_purchase_fk", columns: [t.projectId, t.purchaseId],
    foreignColumns: [purchase.projectId, purchase.id] }).onDelete("restrict"),
  foreignKey({ name: "adjustment_agreement_fk", columns: [t.projectId, t.programId, t.version],
    foreignColumns: [adjustmentAdmission.projectId, adjustmentAdmission.programId, adjustmentAdmission.version] }).onDelete("restrict"),
  check("adjustment_request", sql`${t.resourceType} IN ('order','invoice') AND ${t.amountMinor}>0 AND isfinite(${t.occurredAt})
    AND ${t.currency} IN ('USD','GBP','EUR','RUB') AND ${t.orderId} ~ '[^[:space:]]' AND ${t.customerExternalId} ~ '[^[:space:]]'
    AND ${t.evidenceId} ~ '[^[:space:]]' AND ${t.externalOperationId} ~ '[^[:space:]]'
    AND ((${t.kind}='restoration' AND ${t.reversesExternalOperationId} ~ '[^[:space:]]'
      AND ${t.reversesExternalOperationId}<>${t.externalOperationId}) OR
      (${t.kind} IN ('refund','dispute_loss','cancellation') AND ${t.reversesExternalOperationId} IS NULL)) IS TRUE`),
  check("adjustment_result", sql`((${t.state} IN ('pending','review') AND ${t.reason} ~ '[^[:space:]]' AND
    num_nonnulls(${t.policy},${t.roundingPolicy},${t.applicationSequence},${t.originalPaidMinor},${t.remainingPaidMinor},${t.version},${t.appliedAt})=0)
    OR (${t.state}='applied' AND ${t.reason} IS NULL AND ${t.purchaseId} IS NOT NULL AND ${t.version}>0 AND ${t.appliedAt} IS NOT NULL
      AND ${t.policy}='proportional' AND ${t.roundingPolicy}='half_up' AND ${t.applicationSequence}>0 AND ${t.originalPaidMinor}>0
      AND ${t.remainingPaidMinor} BETWEEN 0 AND ${t.originalPaidMinor})) IS TRUE`),
]);

export const commissionDelta = partner.table("commission_delta", {
  ...account(), commissionId: text("commission_id").notNull(), adjustmentId: text("adjustment_id").notNull(),
  currency: text("currency", { enum: currencies }).notNull(), originalMinor: minor("original_minor").notNull(),
  previousTargetMinor: minor("previous_target_minor").notNull(), targetMinor: minor("target_minor").notNull(),
  deltaMinor: minor("delta_minor").notNull(),
}, t => [
  primaryKey({ columns: [t.projectId, t.commissionId, t.adjustmentId] }),
  foreignKey({ name: "delta_adjustment_fk", columns: [t.projectId, t.adjustmentId, t.currency],
    foreignColumns: [adjustment.projectId, adjustment.id, adjustment.currency] }).onDelete("restrict"),
  check("delta_target", sql`${t.originalMinor}>0 AND ${t.previousTargetMinor} BETWEEN 0 AND ${t.originalMinor}
    AND ${t.targetMinor} BETWEEN 0 AND ${t.originalMinor} AND ${t.deltaMinor}=${t.targetMinor}-${t.previousTargetMinor}`),
]);

export const commissionNet = partner.view("commission_net", {
  ...account(), id: text("id").notNull(), programId: text("program_id").notNull(), eventId: text("event_id"), ruleId: text("rule_id"),
  type: text("type").notNull(), currency: text("currency"), originalMinor: minor("original_minor"),
  adjustedMinor: minor("adjusted_minor").notNull(), netMinor: minor("net_minor"),
  status: text("status", { enum: statuses }).notNull(), disbursedAt: instant("disbursed_at"),
  createdAt: instant("created_at").notNull(), payoutManaged: boolean("payout_managed").notNull(),
}).existing();

type Recipient = { name: string; details: string; providedAt: string; providedBy: string };
const recipient = () => jsonb("recipient").$type<Recipient>().notNull();
export const payoutRecipient = partner.table("payout_recipient", {
  ...account(), recipient: recipient(),
}, t => [
  primaryKey({ columns: [t.projectId, t.participantId] }),
  foreignKey({ name: "recipient_owner_fk", columns: [t.projectId, t.participantId],
    foreignColumns: [owner.projectId, owner.participantId] }).onDelete("restrict"),
]);

export const payout = partner.table("payout", {
  ...account(), id: text("id").primaryKey(), requestedBy: person("requested_by").notNull(),
  idempotencyKey: text("idempotency_key").notNull(), recipient: recipient(), currency: text("currency", { enum: currencies }).notNull(),
  amountMinor: minor("amount_minor").notNull(), status: text("status", { enum: payoutStates }).notNull().default("requested"),
  createdAt: recorded("created_at"), updatedAt: recorded("updated_at"),
  assignedTo: person("assigned_to"), executionMethod: text("execution_method"), provider: text("provider"), executionNamespace: text("execution_namespace"),
  confirmedBy: person("confirmed_by"), confirmationKey: text("confirmation_key"), completedAt: instant("completed_at"),
  externalReference: text("external_reference"), paymentAndNoRefundVerified: boolean("payment_and_no_refund_verified"),
  rejectedBy: person("rejected_by"), reason: text("reason"), transferNotExecutedVerified: boolean("transfer_not_executed_verified"),
  importEvidence: text("import_evidence"),
}, t => [
  unique("payout_request").on(t.projectId, t.participantId, t.idempotencyKey),
  unique("payout_account").on(t.projectId, t.participantId, t.currency, t.id),
  uniqueIndex("payout_execution").on(t.executionNamespace, t.provider, t.externalReference).where(sql`${t.status}='completed'`),
  foreignKey({ name: "payout_owner_fk", columns: [t.projectId, t.requestedBy, t.participantId],
    foreignColumns: [owner.projectId, owner.userId, owner.participantId] }).onDelete("restrict"),
  check("payout_request_shape", sql`${t.amountMinor}>0 AND ${t.currency} IN ('USD','GBP','EUR','RUB') AND
    length(${t.idempotencyKey}) BETWEEN 1 AND 200 AND ${t.idempotencyKey} ~ '[^[:space:]]' AND ${t.updatedAt}>=${t.createdAt}
    AND (${t.importEvidence} IS NULL OR ${t.importEvidence} ~ '[^[:space:]]')`),
  check("payout_assignment", sql`((${t.status} IN ('requested','rejected') AND num_nonnulls(${t.assignedTo},${t.executionMethod},${t.provider},${t.executionNamespace})=0)
    OR (${t.status} IN ('processing','completed','rejected') AND ${t.assignedTo} IS NOT NULL AND ${t.executionMethod}='manual'
      AND ${t.provider}='manual' AND ${t.executionNamespace} ~ '[^[:space:]]' AND btrim(${t.executionNamespace})=${t.executionNamespace})) IS TRUE`),
  check("payout_confirmation", sql`(CASE WHEN ${t.status}='completed' THEN ${t.confirmedBy}=${t.assignedTo}
    AND ${t.paymentAndNoRefundVerified} AND ${t.completedAt}>=${t.createdAt} AND ${t.completedAt}<=${t.updatedAt}
    AND length(${t.externalReference}) BETWEEN 1 AND 200 AND ${t.externalReference} ~ '[^[:space:]]'
    AND ${t.externalReference}=btrim(${t.externalReference}) AND length(${t.confirmationKey}) BETWEEN 1 AND 200
    AND ${t.confirmationKey} ~ '[^[:space:]]' ELSE num_nonnulls(${t.confirmedBy},${t.confirmationKey},${t.completedAt},
      ${t.externalReference},${t.paymentAndNoRefundVerified})=0 END) IS TRUE`),
  check("payout_rejection", sql`(CASE WHEN ${t.status}='rejected' THEN ${t.rejectedBy} IS NOT NULL
    AND length(${t.reason}) BETWEEN 1 AND 500 AND ${t.reason} ~ '[^[:space:]]' AND ${t.reason}=btrim(${t.reason})
    AND ${t.transferNotExecutedVerified} IS NOT NULL AND (${t.assignedTo} IS NULL OR
      (${t.transferNotExecutedVerified} AND ${t.rejectedBy}=${t.assignedTo}))
    ELSE num_nonnulls(${t.rejectedBy},${t.reason},${t.transferNotExecutedVerified})=0 END) IS TRUE`),
]);

// One snapshot per accepted transition, never a new command to send money.
export const payoutAction = partner.table("payout_action", {
  ...account(), payoutId: text("payout_id").notNull(), currency: text("currency", { enum: currencies }).notNull(),
  sequence: integer("sequence").notNull(), actorId: person("actor_id").notNull(),
  status: text("status", { enum: payoutStates }).notNull(), createdAt: instant("created_at").notNull(),
  evidence: jsonb("evidence").notNull(),
}, t => [
  primaryKey({ columns: [t.projectId, t.payoutId, t.sequence] }),
  unique("payout_transition").on(t.projectId, t.payoutId, t.status),
  foreignKey({ name: "action_payout_fk", columns: [t.projectId, t.participantId, t.currency, t.payoutId],
    foreignColumns: [payout.projectId, payout.participantId, payout.currency, payout.id] }).onDelete("restrict"),
  check("action_shape", sql`jsonb_typeof(${t.evidence})='object' AND ((${t.status}='requested' AND ${t.sequence}=1)
    OR (${t.status}='processing' AND ${t.sequence}=2) OR (${t.status}='rejected' AND ${t.sequence} IN (2,3))
    OR (${t.status}='completed' AND ${t.sequence}=3))`),
]);
