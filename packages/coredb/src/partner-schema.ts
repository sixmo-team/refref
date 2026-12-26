import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, foreignKey, index, integer, jsonb, pgSchema,
  primaryKey, text, timestamp, unique, uniqueIndex,
} from "drizzle-orm/pg-core";
import * as native from "./schema.js";

// Only these exports belong to the partner journal. Never re-export a native
// table here: the references below are to the already migrated public schema.
export const partner = pgSchema("partner");
const instant = (name: string) => timestamp(name, { withTimezone: true });
const record = () => ({
  id: text("id").primaryKey(),
  createdAt: instant("created_at").notNull().defaultNow(),
  updatedAt: instant("updated_at").notNull().defaultNow(),
});
const person = (name: string) => text(name).references(() => native.user.id, { onDelete: "restrict" });
const modes = ["classic", "frozen", "offer"] as const;
const engines = ["native", "partner"] as const;
const kinds = ["individual", "group"] as const;

export const eventDefinition = partner.table("event_definition", {
  ...record(),
  type: text("type").notNull().unique(),
  name: text("name").notNull(),
  description: text("description"),
  config: jsonb("config"),
});

// No row means native only. Admission and the evidence map are not app-writable.
export const projectPolicy = partner.table("project_policy", {
  projectId: text("project_id").primaryKey().references(() => native.project.id, { onDelete: "restrict" }),
  ingress: text("ingress", { enum: ["partner", "mixed"] }).notNull(),
  customerKind: text("customer_kind", { enum: kinds }).notNull(),
  mixedEvidence: text("mixed_evidence"),
  customDefinitionIds: text("custom_definition_ids").array().notNull().default(sql`'{}'::text[]`),
  // An old campaign may use a separately reviewed merchant domain.
  landingOrigins: text("landing_origins").array().notNull().default(sql`'{}'::text[]`),
}, (t) => [
  check("policy_customer_kind", sql`${t.customerKind} IN ('individual','group')`),
  check("policy_ingress", sql`(${t.ingress}='partner' AND ${t.mixedEvidence} IS NULL) OR
    (${t.ingress}='mixed' AND ${t.mixedEvidence} IS NOT NULL AND btrim(${t.mixedEvidence})<>'')`),
]);
const project = () => text("project_id").notNull().references(() => projectPolicy.projectId, { onDelete: "restrict" });

// One verified economic subject can have multiple native IDs, but only one
// engine, even across a change of account owner or an external-ID rekey.
export const purchaseDomain = partner.table("purchase_domain", {
  projectId: text("project_id").notNull().references(() => native.project.id, { onDelete: "restrict" }),
  id: text("id").notNull(),
  engine: text("engine", { enum: engines }).notNull(),
  evidence: text("evidence").notNull(),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.id] }),
  check("purchase_domain_verified", sql`${t.engine} IN ('native','partner') AND btrim(${t.id})<>'' AND btrim(${t.evidence})<>''`),
]);
export const purchaseScope = partner.table("purchase_scope", {
  projectId: text("project_id").notNull(),
  participantId: text("participant_id").notNull(),
  domainId: text("domain_id").notNull(),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.participantId] }),
  foreignKey({ name: "scope_domain_fk", columns: [t.projectId, t.domainId],
    foreignColumns: [purchaseDomain.projectId, purchaseDomain.id] }).onDelete("restrict"),
  foreignKey({ name: "scope_participant_fk", columns: [t.projectId, t.participantId],
    foreignColumns: [native.participant.projectId, native.participant.id] }).onDelete("restrict"),
]);

export const consoleAdmission = partner.table("console_admission", {
  userId: text("user_id").primaryKey().references(() => native.user.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull(),
});
export const accountState = partner.table("account_state", {
  userId: person("user_id").primaryKey(),
  banned: boolean("banned"),
  banReason: text("ban_reason"),
  banExpires: instant("ban_expires"),
  service: boolean("service").notNull().default(false),
});
export const owner = partner.table("owner", {
  projectId: project(),
  userId: person("user_id").notNull(),
  participantId: text("participant_id").notNull(),
  kind: text("kind").notNull().default("individual"),
  verifiedBy: person("verified_by").notNull(),
  verifiedAt: instant("verified_at").notNull().defaultNow(),
  evidence: text("evidence"),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.userId] }),
  unique("owner_participant").on(t.projectId, t.participantId),
  unique("owner_binding").on(t.projectId, t.userId, t.participantId),
  index("owner_memberships").on(t.userId, t.projectId),
  foreignKey({ name: "owner_person_fk", columns: [t.projectId, t.participantId, t.kind],
    foreignColumns: [native.participant.projectId, native.participant.id, native.participant.kind] }).onDelete("restrict"),
  check("owner_person", sql`${t.kind}='individual' AND (${t.evidence} IS NULL OR btrim(${t.evidence})<>'')`),
]);
export const identity = partner.table("identity", {
  projectId: project(),
  participantId: text("participant_id").notNull(),
  kind: text("kind", { enum: kinds }).notNull(),
  origin: text("origin", { enum: ["classic", "tenant", "console"] }).notNull(),
  externalId: text("external_id").notNull(),
  userId: text("user_id"),
  createdAt: instant("created_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.origin, t.kind, t.externalId] }),
  unique("identity_binding").on(t.projectId, t.participantId, t.origin),
  foreignKey({ name: "identity_native_fk", columns: [t.projectId, t.participantId, t.kind],
    foreignColumns: [native.participant.projectId, native.participant.id, native.participant.kind] }).onDelete("restrict"),
  foreignKey({ name: "identity_console_owner_fk", columns: [t.projectId, t.userId, t.participantId],
    foreignColumns: [owner.projectId, owner.userId, owner.participantId] }).onDelete("restrict"),
  check("identity_origin", sql`btrim(${t.externalId})<>'' AND ${t.kind} IN ('individual','group') AND (
    (${t.origin}='tenant' AND ${t.kind}='group' AND ${t.userId} IS NULL) OR
    (${t.origin}='console' AND ${t.kind}='individual' AND ${t.userId} IS NOT NULL) OR
    (${t.origin}='classic' AND ${t.userId} IS NULL))`),
]);

export const program = partner.table("program", {
  ...record(),
  projectId: project(),
  templateId: text("template_id").notNull(),
  name: text("name").notNull(),
  mode: text("mode", { enum: modes }).notNull(),
  version: integer("version").notNull().default(1),
  revision: integer("revision").notNull().default(1),
  startDate: instant("start_date"),
  endDate: instant("end_date"),
  status: text("status").notNull(),
  // Deliberately not the native widget schema: retain unrecognized legacy keys.
  config: jsonb("config"),
  selfService: boolean("self_service").notNull().default(false),
  serverTracking: boolean("server_tracking").notNull().default(false),
  approvedEconomics: jsonb("approved_economics"),
  approvedBy: person("approved_by"),
  approvedAt: instant("approved_at"),
}, (t) => [
  unique("program_scope").on(t.projectId, t.id),
  unique("program_template_slot").on(t.projectId, t.templateId),
  check("program_version", sql`${t.mode} IN ('classic','frozen','offer') AND ${t.version}>0 AND ${t.revision}>0`),
  check("program_review", sql`num_nonnulls(${t.approvedEconomics},${t.approvedBy},${t.approvedAt}) IN (0,3)
    AND (${t.approvedEconomics} IS NULL OR jsonb_typeof(${t.approvedEconomics})='object')`),
]);
export const rule = partner.table("rule", {
  ...record(),
  projectId: text("project_id").notNull(),
  programId: text("program_id").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  type: text("type").notNull(),
  config: jsonb("config").notNull(),
  origin: text("origin", { enum: ["template", "custom", "unresolved"] }).notNull(),
  priority: integer("priority"),
  isActive: boolean("is_active"),
}, (t) => [
  unique("rule_scope").on(t.projectId, t.programId, t.id),
  foreignKey({ name: "rule_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  check("rule_origin", sql`${t.origin} IN ('template','custom','unresolved')`),
]);
// Approval is a financial fact even when enrollment stays private. Publications
// and subsequent drafts must not replace the record an order relied upon.
export const programReview = partner.table("program_review", {
  projectId: text("project_id").notNull(),
  programId: text("program_id").notNull(),
  version: integer("version").notNull(),
  approvedBy: person("approved_by").notNull(),
  approvedAt: instant("approved_at").notNull(),
  startDate: instant("start_date"),
  endDate: instant("end_date"),
  digest: text("digest").notNull(),
  economics: jsonb("economics").notNull(),
  rewardConfig: jsonb("reward_config").notNull(),
  effectiveRules: jsonb("effective_rules").notNull(),
  confirmation: jsonb("confirmation").notNull(),
}, t => [
  primaryKey({ columns: [t.projectId, t.programId, t.version] }),
  foreignKey({ name: "review_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  check("review_valid", sql`${t.version}>0 AND ${t.digest} ~ '^[0-9a-f]{64}$' AND
    jsonb_typeof(${t.economics})='object' AND jsonb_typeof(${t.rewardConfig})='object' AND
    jsonb_typeof(${t.effectiveRules})='array' AND jsonb_typeof(${t.confirmation})='object'`),
]);
// Only the offline, reconciled order ledger may supply pre-cutover proof.
// A merchant API key cannot create evidence to approve a superseded price.
export const orderEvidence = partner.table("order_evidence", {
  projectId: text("project_id").notNull(),
  orderId: text("order_id").notNull(),
  programId: text("program_id").notNull(),
  version: integer("version").notNull(),
  externalId: text("external_id").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  closedAt: instant("closed_at").notNull(),
  evidence: text("evidence").notNull(),
}, t => [
  primaryKey({ columns: [t.projectId, t.orderId] }),
  foreignKey({ name: "order_review_fk", columns: [t.projectId, t.programId, t.version],
    foreignColumns: [programReview.projectId, programReview.programId, programReview.version] }).onDelete("restrict"),
  check("order_evidence_shape", sql`(btrim(${t.evidence})<>'' AND btrim(${t.externalId})<>'' AND btrim(${t.orderId})<>''
    AND ${t.snapshot}#>>'{attribution,productId}'=${t.projectId} AND ${t.snapshot}#>>'{attribution,programId}'=${t.programId}
    AND (${t.snapshot}->>'acceptedAt')::timestamptz<=${t.closedAt}) IS TRUE`),
]);
export const terms = partner.table("terms", {
  ...record(),
  projectId: text("project_id").notNull(),
  programId: text("program_id").notNull(),
  mode: text("mode", { enum: modes }).notNull(),
  version: integer("version").notNull(),
  body: text("body").notNull(),
  effectiveRules: jsonb("effective_rules").notNull(),
  economics: jsonb("economics").notNull(),
  startDate: instant("start_date"),
  endDate: instant("end_date"),
  fingerprint: text("fingerprint").notNull(),
  // Retain the immutable F document ingredients alongside the checked Core
  // projection. Never use the legacy hash to authorize a new revision.
  sourceEdition: jsonb("source_edition"),
  publishedBy: person("published_by").notNull(),
}, (t) => [
  unique("terms_scope").on(t.projectId, t.programId, t.id),
  index("terms_publication").on(t.projectId, t.programId, t.createdAt.desc(), t.id.desc()),
  foreignKey({ name: "terms_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  check("terms_published", sql`${t.mode} IN ('classic','frozen','offer') AND ${t.version}>0
    AND length(btrim(${t.body})) BETWEEN 200 AND 30000 AND btrim(${t.fingerprint})<>''
    AND jsonb_typeof(${t.effectiveRules})='array' AND jsonb_typeof(${t.economics})='object'`),
]);
export const acceptance = partner.table("acceptance", {
  ...record(),
  projectId: text("project_id").notNull(),
  programId: text("program_id").notNull(),
  participantId: text("participant_id").notNull(),
  userId: text("user_id").notNull(),
  termsId: text("terms_id").notNull(),
}, (t) => [
  unique("acceptance_once").on(t.projectId, t.programId, t.userId, t.termsId),
  foreignKey({ name: "acceptance_owner_fk", columns: [t.projectId, t.userId, t.participantId],
    foreignColumns: [owner.projectId, owner.userId, owner.participantId] }).onDelete("restrict"),
  foreignKey({ name: "acceptance_terms_fk", columns: [t.projectId, t.programId, t.termsId],
    foreignColumns: [terms.projectId, terms.programId, terms.id] }).onDelete("restrict"),
]);

export const codeKey = partner.table("code_key", {
  normalized: text("normalized").primaryKey(),
  engine: text("engine", { enum: engines }).notNull(),
}, (t) => [check("code_key_engine", sql`${t.engine} IN ('native','partner')`)]);
export const code = partner.table("code", {
  ...record(),
  projectId: text("project_id").notNull(),
  programId: text("program_id").notNull(),
  participantId: text("participant_id").notNull(),
  code: text("code").notNull().unique(),
  isActive: boolean("is_active").notNull().default(true),
}, (t) => [
  unique("code_scope").on(t.projectId, t.id),
  unique("code_attribution").on(t.projectId, t.programId, t.participantId, t.id, t.code),
  index("code_by_owner").on(t.projectId, t.participantId, t.createdAt.desc(), t.id.desc()),
  foreignKey({ name: "code_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  foreignKey({ name: "code_participant_fk", columns: [t.projectId, t.participantId],
    foreignColumns: [native.participant.projectId, native.participant.id] }).onDelete("restrict"),
  check("code_canonical", sql`${t.code} COLLATE "C" ~ '^[a-z0-9]{3,32}$'`),
]);
// Provisioned by the operator. Giving out an API key alone exposes nothing.
// Recipient is the immutable Better Auth key ID, never its secret or a URL.
export const landingGrant = partner.table("landing_grant", {
  projectId: project(), programId: text("program_id").notNull(), participantId: text("participant_id").notNull(),
  recipient: text("recipient").notNull(), destinationOrigin: text("destination_origin").notNull(),
  displayName: boolean("display_name").notNull().default(false), emailProofRef: text("email_proof_ref"),
  proofRef: text("proof_ref").notNull(), validUntil: instant("valid_until").notNull(), revokedAt: instant("revoked_at"),
}, t => [
  primaryKey({ columns: [t.projectId, t.programId, t.participantId, t.recipient] }),
  foreignKey({ name: "landing_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  foreignKey({ name: "landing_participant_fk", columns: [t.projectId, t.participantId],
    foreignColumns: [native.participant.projectId, native.participant.id] }).onDelete("restrict"),
  check("landing_proof", sql`btrim(${t.proofRef})<>'' AND btrim(${t.recipient})<>'' AND isfinite(${t.validUntil}) AND
    (${t.emailProofRef} IS NULL OR (btrim(${t.emailProofRef})<>'' AND ${t.emailProofRef}<>${t.proofRef}))`),
]);

export const link = partner.table("link", {
  ...record(),
  projectId: text("project_id").notNull(),
  productSlug: text("product_slug").notNull(),
  slug: text("slug").notNull(),
  normalizedSlug: text("normalized_slug").generatedAlwaysAs(sql`lower(slug)`),
  codeId: text("code_id").notNull(),
  destination: text("destination").notNull(),
}, (t) => [
  unique("link_exact_old_product").on(t.productSlug, t.normalizedSlug),
  foreignKey({ name: "link_code_fk", columns: [t.projectId, t.codeId],
    foreignColumns: [code.projectId, code.id] }).onDelete("restrict"),
]);
export const referral = partner.table("referral", {
  ...record(),
  projectId: project(),
  programId: text("program_id"),
  referrerId: text("referrer_id").notNull(),
  externalId: text("external_id").notNull(),
  codeId: text("code_id"),
  appliedCode: text("applied_code"),
  name: text("name"),
  email: text("email"),
}, (t) => [
  unique("referral_scope").on(t.projectId, t.id),
  unique("referral_program_scope").on(t.projectId, t.programId, t.id),
  unique("referral_code_scope").on(t.projectId, t.id, t.codeId),
  index("referral_customer").on(t.projectId, t.externalId, t.programId),
  foreignKey({ name: "referral_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  foreignKey({ name: "referral_referrer_fk", columns: [t.projectId, t.referrerId],
    foreignColumns: [native.participant.projectId, native.participant.id] }).onDelete("restrict"),
  foreignKey({ name: "referral_code_fk", columns: [t.projectId, t.programId, t.referrerId, t.codeId, t.appliedCode],
    foreignColumns: [code.projectId, code.programId, code.participantId, code.id, code.code] }).onDelete("restrict"),
  check("referral_pair", sql`(${t.codeId} IS NULL)=(${t.appliedCode} IS NULL) AND (${t.codeId} IS NULL OR ${t.programId} IS NOT NULL)`),
]);

export const event = partner.table("event", {
  ...record(),
  projectId: project(),
  programId: text("program_id"),
  participantId: text("participant_id"),
  referralId: text("referral_id"),
  codeId: text("code_id"),
  definitionId: text("definition_id").notNull().references(() => eventDefinition.id, { onDelete: "restrict" }),
  mode: text("mode", { enum: modes }).notNull(),
  profile: text("profile", { enum: ["direct", "partner", "unknown"] }).notNull(),
  transport: text("transport", { enum: ["api", "web", "unknown"] }).notNull(),
  status: text("status").notNull().default("pending"),
  statusRevision: integer("status_revision").notNull().default(0),
  outcome: text("outcome", { enum: ["pending", "processed", "failed", "unknown"] }).notNull().default("pending"),
  businessKey: text("business_key"),
  // V1/V2 share an order domain; an invoice may have the same literal ID.
  invoice: boolean("invoice").generatedAlwaysAs(sql`mode='offer'`),
  occurredAt: instant("occurred_at"),
  metadata: jsonb("metadata"),
  ruleSnapshot: jsonb("rule_snapshot"),
}, (t) => [
  unique("event_scope").on(t.projectId, t.id),
  unique("event_program_scope").on(t.projectId, t.programId, t.id),
  unique("event_purchase_scope").on(t.projectId, t.id, t.mode, t.businessKey),
  unique("event_business_key").on(t.projectId, t.definitionId, t.invoice, t.businessKey),
  index("event_range").on(t.projectId, t.occurredAt, t.id),
  index("event_code_range").on(t.projectId, t.codeId, t.occurredAt),
  foreignKey({ name: "event_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  foreignKey({ name: "event_participant_fk", columns: [t.projectId, t.participantId],
    foreignColumns: [native.participant.projectId, native.participant.id] }).onDelete("restrict"),
  // B can omit programId despite having a known referral. MATCH SIMPLE on
  // the second FK alone would let that path cross the project boundary.
  foreignKey({ name: "event_referral_fk", columns: [t.projectId, t.referralId],
    foreignColumns: [referral.projectId, referral.id] }).onDelete("restrict"),
  foreignKey({ name: "event_referral_program_fk", columns: [t.projectId, t.programId, t.referralId],
    foreignColumns: [referral.projectId, referral.programId, referral.id] }).onDelete("restrict"),
  foreignKey({ name: "event_referral_code_fk", columns: [t.projectId, t.referralId, t.codeId],
    foreignColumns: [referral.projectId, referral.id, referral.codeId] }).onDelete("restrict"),
  check("event_origin", sql`${t.transport} IN ('api','web','unknown') AND ${t.profile} IN ('direct','partner','unknown')
    AND (${t.profile}<>'direct' OR (${t.mode}='classic' AND ${t.transport}='api'))
    AND ((${t.transport}<>'unknown' AND ${t.profile}<>'unknown') OR ${t.outcome}='unknown')
    AND ${t.outcome} IN ('pending','processed','failed','unknown') AND (${t.codeId} IS NULL OR ${t.referralId} IS NOT NULL)`),
  check("event_shape", sql`((${t.mode}='classic' AND (${t.metadata} IS NULL OR
      (jsonb_typeof(${t.metadata})='object' AND NOT (${t.metadata} ?| ARRAY['orderAmountMinor','referralSnapshot'])
       AND (NOT (${t.metadata} ? 'schemaVersion') OR ${t.metadata}->'schemaVersion'='1'::jsonb)))
      AND (${t.outcome}='unknown' OR (jsonb_typeof(${t.ruleSnapshot})='object' AND ${t.ruleSnapshot} ? 'revision'
        AND jsonb_typeof(${t.ruleSnapshot}->'rules')='array'))) OR
    (${t.mode}='frozen' AND ${t.transport} IN ('api','unknown') AND ${t.outcome} IN ('processed','unknown')
      AND num_nonnulls(${t.programId},${t.participantId},${t.referralId},${t.codeId},${t.occurredAt},${t.businessKey})=6
      AND ${t.metadata}->'schemaVersion'='2'::jsonb AND ${t.metadata}->>'source'='api'
      AND ${t.metadata}->>'orderId'=${t.businessKey} AND ${t.metadata}#>'{referralSnapshot,schemaVersion}'='1'::jsonb
      AND ${t.metadata}#>'{referralSnapshot,calculationVersion}'='1'::jsonb) OR
    (${t.mode}='offer' AND ${t.transport}='api' AND ${t.profile}='partner' AND ${t.outcome}='processed' AND ${t.status}='processed'
      AND num_nonnulls(${t.programId},${t.participantId},${t.referralId},${t.codeId},${t.occurredAt},${t.businessKey})=6
      AND ${t.metadata}->'schemaVersion'='3'::jsonb AND ${t.metadata}->>'source'='api'
      AND ${t.metadata}->>'invoiceId'=${t.businessKey} AND ${t.metadata}->>'currency'='RUB'
      AND ${t.metadata}->>'paidMinor' ~ '^[1-9][0-9]*$' AND jsonb_typeof(${t.ruleSnapshot}->'rules')='array')) IS TRUE`),
]);
export const eventStatusHistory = partner.table("event_status_history", {
  projectId: text("project_id").notNull(),
  eventId: text("event_id").notNull(),
  revision: integer("revision").notNull(),
  actorId: person("actor_id").notNull(),
  fromStatus: text("from_status").notNull(),
  toStatus: text("to_status").notNull(),
  changedAt: instant("changed_at").notNull().defaultNow(),
  reason: text("reason").notNull(),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.eventId, t.revision] }),
  foreignKey({ name: "history_event_fk", columns: [t.projectId, t.eventId],
    foreignColumns: [event.projectId, event.id] }).onDelete("restrict"),
  check("history_transition", sql`${t.revision}>0 AND ${t.fromStatus}<>${t.toStatus}
    AND ${t.toStatus} IN ('pending','processed','failed') AND btrim(${t.reason})<>''`),
]);

const resource = () => ({
  projectId: project(),
  sourceNamespaceId: text("source_namespace_id").notNull(),
  resourceType: text("resource_type").notNull(),
  externalResourceId: text("external_resource_id").notNull(),
});
export const purchase = partner.table("purchase", {
  ...record(),
  ...resource(),
  eventId: text("event_id").notNull(),
  programId: text("program_id"),
  buyerId: text("buyer_id"),
  mode: text("mode", { enum: modes }).notNull(),
  paidMinor: bigint("paid_minor", { mode: "bigint" }),
  currency: text("currency"),
  firstPaidOnly: boolean("first_paid_only").notNull().default(false),
}, (t) => [
  unique("purchase_project_id").on(t.projectId, t.id),
  unique("purchase_event").on(t.projectId, t.eventId),
  unique("purchase_first_target").on(t.projectId, t.buyerId, t.eventId, t.firstPaidOnly),
  foreignKey({ name: "purchase_event_fk", columns: [t.projectId, t.eventId, t.mode, t.externalResourceId],
    foreignColumns: [event.projectId, event.id, event.mode, event.businessKey] }).onDelete("restrict"),
  foreignKey({ name: "purchase_source_fk", columns: [t.projectId, t.sourceNamespaceId],
    foreignColumns: [native.sourceNamespace.projectId, native.sourceNamespace.id] }).onDelete("restrict"),
  foreignKey({ name: "purchase_buyer_fk", columns: [t.projectId, t.buyerId],
    foreignColumns: [native.participant.projectId, native.participant.id] }).onDelete("restrict"),
  foreignKey({ name: "purchase_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  check("purchase_shape", sql`${t.resourceType}=CASE WHEN ${t.mode}='offer' THEN 'invoice' ELSE 'order' END
    AND btrim(${t.externalResourceId})<>'' AND (
    (${t.mode}='classic' AND NOT ${t.firstPaidOnly}) OR (${t.mode} IN ('frozen','offer') AND ${t.programId} IS NOT NULL
      AND ${t.buyerId} IS NOT NULL AND ${t.paidMinor} IS NOT NULL AND ${t.paidMinor}>0
      AND ${t.currency} IS NOT NULL AND ${t.currency} ~ '^[A-Z]{3}$'))`),
]);
export const firstClaim = partner.table("first_claim", {
  projectId: text("project_id").notNull(),
  buyerId: text("buyer_id").notNull(),
  eventId: text("event_id").notNull(),
  firstPaidOnly: boolean("first_paid_only").notNull().default(true),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.buyerId] }),
  check("first_claim_only", sql`${t.firstPaidOnly}`),
  foreignKey({ name: "claim_payment_fk", columns: [t.projectId, t.buyerId, t.eventId, t.firstPaidOnly],
    foreignColumns: [purchase.projectId, purchase.buyerId, purchase.eventId, purchase.firstPaidOnly] }).onDelete("restrict"),
]);
export const commission = partner.table("commission", {
  ...record(),
  projectId: text("project_id").notNull(),
  programId: text("program_id").notNull(),
  participantId: text("participant_id").notNull(),
  ruleId: text("rule_id"),
  eventId: text("event_id"),
  type: text("type").notNull(),
  initialStatus: text("initial_status").notNull(),
  amountMinor: bigint("amount_minor", { mode: "bigint" }),
  currency: text("currency"),
  disbursedAt: instant("disbursed_at"),
  metadata: jsonb("metadata"),
}, (t) => [
  unique("commission_fact").on(t.projectId, t.eventId, t.ruleId, t.participantId),
  index("commission_owner_range").on(t.projectId, t.participantId, t.createdAt, t.id),
  foreignKey({ name: "commission_participant_fk", columns: [t.projectId, t.participantId],
    foreignColumns: [native.participant.projectId, native.participant.id] }).onDelete("restrict"),
  foreignKey({ name: "commission_program_fk", columns: [t.projectId, t.programId],
    foreignColumns: [program.projectId, program.id] }).onDelete("restrict"),
  foreignKey({ name: "commission_rule_fk", columns: [t.projectId, t.programId, t.ruleId],
    foreignColumns: [rule.projectId, rule.programId, rule.id] }).onDelete("restrict"),
  foreignKey({ name: "commission_event_fk", columns: [t.projectId, t.programId, t.eventId],
    foreignColumns: [event.projectId, event.programId, event.id] }).onDelete("restrict"),
]);

// Only the installation operator may attest an EE cutover. The reviewed
// terms (including the benefit and period) are immutable; disabling intake
// must not strand callbacks for already reserved applications.
export const offerAdmission = partner.table("offer_admission", {
  projectId: project(), programId: text("program_id").notNull(), termsId: text("terms_id").notNull(),
  evidence: text("evidence").notNull(), enabled: boolean("enabled").notNull().default(false),
}, t => [
  primaryKey({ columns: [t.projectId, t.programId, t.termsId] }),
  check("offer_admission_evidence", sql`btrim(${t.evidence})<>''`),
  foreignKey({ name: "offer_admission_terms_fk", columns: [t.projectId, t.programId, t.termsId],
    foreignColumns: [terms.projectId, terms.programId, terms.id] }).onDelete("restrict"),
]);

export const reservation = partner.table("reservation", {
  ...record(), projectId: project(), programId: text("program_id").notNull(), termsId: text("terms_id").notNull(),
  checkoutId: text("checkout_id").notNull(), buyerId: text("buyer_id").notNull(), codeId: text("code_id").notNull(),
  sourceNamespaceId: text("source_namespace_id").notNull(), invoiceId: text("invoice_id"),
  phase: text("phase", { enum: ["reserved", "bound", "consumed", "released"] }).notNull(),
  request: jsonb("request").notNull(), offer: jsonb("offer").notNull(), binding: jsonb("binding"), closure: jsonb("closure"),
}, t => [
  unique("reservation_scope").on(t.projectId, t.id),
  unique("reservation_checkout").on(t.projectId, t.checkoutId),
  unique("reservation_invoice").on(t.projectId, t.invoiceId),
  uniqueIndex("reservation_usage").on(t.projectId, t.buyerId, t.codeId).where(sql`${t.phase}<>'released'`),
  foreignKey({ name: "reservation_terms_fk", columns: [t.projectId, t.programId, t.termsId],
    foreignColumns: [offerAdmission.projectId, offerAdmission.programId, offerAdmission.termsId] }).onDelete("restrict"),
  foreignKey({ name: "reservation_code_fk", columns: [t.projectId, t.codeId],
    foreignColumns: [code.projectId, code.id] }).onDelete("restrict"),
  foreignKey({ name: "reservation_buyer_fk", columns: [t.projectId, t.buyerId],
    foreignColumns: [native.participant.projectId, native.participant.id] }).onDelete("restrict"),
  foreignKey({ name: "reservation_source_fk", columns: [t.projectId, t.sourceNamespaceId],
    foreignColumns: [native.sourceNamespace.projectId, native.sourceNamespace.id] }).onDelete("restrict"),
  check("reservation_shape", sql`(${t.phase} IN ('reserved','bound','consumed','released')
    AND (${t.phase}='released')=(${t.closure} IS NOT NULL)
    AND (${t.invoiceId} IS NULL)=(${t.binding} IS NULL)
    AND (${t.phase}<>'reserved' OR ${t.invoiceId} IS NULL) AND (${t.phase}<>'bound' OR ${t.invoiceId} IS NOT NULL)
    AND ${t.request}->>'checkoutId'=${t.checkoutId} AND ${t.request}->>'productId'=${t.projectId}
    AND ${t.request}->>'programId'=${t.programId} AND ${t.request}->>'codeId'=${t.codeId} AND ${t.request}->>'termsId'=${t.termsId}
    AND ${t.offer}->>'codeId'=${t.codeId} AND ${t.offer}->>'termsId'=${t.termsId}
    AND (${t.binding} IS NULL OR (${t.binding}->>'invoiceId'=${t.invoiceId} AND ${t.binding}->>'reservationId'=${t.id}))) IS TRUE`),
]);

export const application = partner.table("application", {
  ...record(), projectId: project(), reservationId: text("reservation_id").notNull(),
  kind: text("kind", { enum: ["zero", "grant", "paid"] }).notNull(),
  invoiceId: text("invoice_id"), assignmentId: text("assignment_id"), purchaseId: text("purchase_id"),
  proof: jsonb("proof").notNull(),
}, t => [
  unique("application_scope").on(t.projectId, t.id),
  unique("application_reservation").on(t.projectId, t.reservationId),
  unique("application_invoice").on(t.projectId, t.invoiceId),
  unique("application_assignment").on(t.projectId, t.assignmentId),
  unique("application_purchase").on(t.projectId, t.purchaseId),
  foreignKey({ name: "application_reservation_fk", columns: [t.projectId, t.reservationId],
    foreignColumns: [reservation.projectId, reservation.id] }).onDelete("restrict"),
  foreignKey({ name: "application_purchase_fk", columns: [t.projectId, t.purchaseId],
    foreignColumns: [purchase.projectId, purchase.id] }).onDelete("restrict"),
  check("application_shape", sql`(${t.kind} IN ('paid','zero','grant') AND num_nonnulls(${t.invoiceId},${t.assignmentId})=1
    AND (${t.kind}='paid')=(${t.purchaseId} IS NOT NULL) AND (${t.kind}='grant')=(${t.assignmentId} IS NOT NULL)
    AND ${t.proof}->>'reservationId'=${t.reservationId} AND btrim(${t.proof}->>'evidenceId')<>''
    AND (CASE WHEN ${t.kind}='grant' THEN ${t.proof}->>'assignmentId'=${t.assignmentId}
      ELSE ${t.proof}->>'kind'=${t.kind} AND ${t.proof}->>'orderId'=${t.invoiceId} END)) IS TRUE`),
]);

// A native adjustment can arrive before its purchase. The same key is then
// pinned to that adjustment until the native root replaces the reservation.
export const resourceOwner = partner.table("resource_owner", {
  ...resource(),
  engine: text("engine", { enum: engines }).notNull(),
  purchaseId: text("purchase_id"),
  pendingAdjustmentId: text("pending_adjustment_id"),
  reservationId: text("reservation_id"),
  applicationId: text("application_id"),
  nativePurchaseId: text("native_purchase_id").generatedAlwaysAs(sql`CASE WHEN engine='native' THEN purchase_id END`),
  partnerPurchaseId: text("partner_purchase_id").generatedAlwaysAs(sql`CASE WHEN engine='partner' THEN purchase_id END`),
}, (t) => [
  primaryKey({ name: "resource_owner_pk", columns: [t.projectId, t.sourceNamespaceId, t.resourceType, t.externalResourceId] }),
  check("resource_engine", sql`${t.engine} IN ('native','partner')
    AND num_nonnulls(${t.purchaseId},${t.pendingAdjustmentId},${t.reservationId},${t.applicationId})=1
    AND (${t.pendingAdjustmentId} IS NULL OR ${t.engine}='native')
    AND (num_nonnulls(${t.reservationId},${t.applicationId})=0 OR (${t.engine}='partner' AND ${t.resourceType}='invoice'))`),
  foreignKey({ name: "resource_reservation_fk", columns: [t.projectId, t.reservationId],
    foreignColumns: [reservation.projectId, reservation.id] }).onDelete("restrict"),
  foreignKey({ name: "resource_application_fk", columns: [t.projectId, t.applicationId],
    foreignColumns: [application.projectId, application.id] }).onDelete("restrict"),
  foreignKey({ name: "resource_source_fk", columns: [t.projectId, t.sourceNamespaceId],
    foreignColumns: [native.sourceNamespace.projectId, native.sourceNamespace.id] }).onDelete("restrict"),
  foreignKey({ name: "resource_native_fk", columns: [t.projectId, t.nativePurchaseId],
    foreignColumns: [native.purchase.projectId, native.purchase.id] }).onDelete("restrict"),
  foreignKey({ name: "resource_partner_fk", columns: [t.projectId, t.partnerPurchaseId],
    foreignColumns: [purchase.projectId, purchase.id] }).onDelete("restrict"),
  foreignKey({ name: "resource_pending_fk", columns: [t.projectId, t.pendingAdjustmentId],
    foreignColumns: [native.purchaseAdjustment.projectId, native.purchaseAdjustment.id] }).onDelete("restrict"),
]);
export const resourceAlias = partner.table("resource_alias", {
  ...resource(),
  rootType: text("root_type").notNull(),
  rootId: text("root_id").notNull(),
  evidence: text("evidence").notNull(),
}, (t) => [
  primaryKey({ name: "resource_alias_pk", columns: [t.projectId, t.sourceNamespaceId, t.resourceType, t.externalResourceId] }),
  check("alias_proof", sql`btrim(${t.evidence})<>'' AND btrim(${t.externalResourceId})<>'' AND ${t.resourceType} IN ('invoice','order')`),
  foreignKey({ name: "alias_root_fk", columns: [t.projectId, t.sourceNamespaceId, t.rootType, t.rootId],
    foreignColumns: [resourceOwner.projectId, resourceOwner.sourceNamespaceId, resourceOwner.resourceType, resourceOwner.externalResourceId] }).onDelete("restrict"),
]);
