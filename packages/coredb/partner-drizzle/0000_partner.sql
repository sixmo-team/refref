CREATE SCHEMA "partner";
--> statement-breakpoint
CREATE TABLE "partner"."acceptance" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"terms_id" text NOT NULL,
	CONSTRAINT "acceptance_once" UNIQUE("project_id","program_id","user_id","terms_id")
);
--> statement-breakpoint
CREATE TABLE "partner"."account_state" (
	"user_id" text PRIMARY KEY NOT NULL,
	"banned" boolean,
	"ban_reason" text,
	"ban_expires" timestamp with time zone,
	"service" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "partner"."application" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"reservation_id" text NOT NULL,
	"kind" text NOT NULL,
	"invoice_id" text,
	"assignment_id" text,
	"purchase_id" text,
	"proof" jsonb NOT NULL,
	CONSTRAINT "application_scope" UNIQUE("project_id","id"),
	CONSTRAINT "application_reservation" UNIQUE("project_id","reservation_id"),
	CONSTRAINT "application_invoice" UNIQUE("project_id","invoice_id"),
	CONSTRAINT "application_assignment" UNIQUE("project_id","assignment_id"),
	CONSTRAINT "application_purchase" UNIQUE("project_id","purchase_id"),
	CONSTRAINT "application_shape" CHECK (("partner"."application"."kind" IN ('paid','zero','grant') AND num_nonnulls("partner"."application"."invoice_id","partner"."application"."assignment_id")=1
    AND ("partner"."application"."kind"='paid')=("partner"."application"."purchase_id" IS NOT NULL) AND ("partner"."application"."kind"='grant')=("partner"."application"."assignment_id" IS NOT NULL)
    AND "partner"."application"."proof"->>'reservationId'="partner"."application"."reservation_id" AND btrim("partner"."application"."proof"->>'evidenceId')<>''
    AND (CASE WHEN "partner"."application"."kind"='grant' THEN "partner"."application"."proof"->>'assignmentId'="partner"."application"."assignment_id"
      ELSE "partner"."application"."proof"->>'kind'="partner"."application"."kind" AND "partner"."application"."proof"->>'orderId'="partner"."application"."invoice_id" END)) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "partner"."code" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"code" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "code_code_unique" UNIQUE("code"),
	CONSTRAINT "code_scope" UNIQUE("project_id","id"),
	CONSTRAINT "code_attribution" UNIQUE("project_id","program_id","participant_id","id","code"),
	CONSTRAINT "code_canonical" CHECK ("partner"."code"."code" COLLATE "C" ~ '^[a-z0-9]{3,32}$')
);
--> statement-breakpoint
CREATE TABLE "partner"."code_key" (
	"normalized" text PRIMARY KEY NOT NULL,
	"engine" text NOT NULL,
	CONSTRAINT "code_key_engine" CHECK ("partner"."code_key"."engine" IN ('native','partner'))
);
--> statement-breakpoint
CREATE TABLE "partner"."commission" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"rule_id" text,
	"event_id" text,
	"type" text NOT NULL,
	"initial_status" text NOT NULL,
	"amount_minor" bigint,
	"currency" text,
	"disbursed_at" timestamp with time zone,
	"metadata" jsonb,
	CONSTRAINT "commission_fact" UNIQUE("project_id","event_id","rule_id","participant_id")
);
--> statement-breakpoint
CREATE TABLE "partner"."console_admission" (
	"user_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "partner"."event" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text,
	"participant_id" text,
	"referral_id" text,
	"code_id" text,
	"definition_id" text NOT NULL,
	"mode" text NOT NULL,
	"profile" text NOT NULL,
	"transport" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"status_revision" integer DEFAULT 0 NOT NULL,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"business_key" text,
	"invoice" boolean GENERATED ALWAYS AS (mode='offer') STORED,
	"occurred_at" timestamp with time zone,
	"metadata" jsonb,
	"rule_snapshot" jsonb,
	CONSTRAINT "event_scope" UNIQUE("project_id","id"),
	CONSTRAINT "event_program_scope" UNIQUE("project_id","program_id","id"),
	CONSTRAINT "event_purchase_scope" UNIQUE("project_id","id","mode","business_key"),
	CONSTRAINT "event_business_key" UNIQUE("project_id","definition_id","invoice","business_key"),
	CONSTRAINT "event_origin" CHECK ("partner"."event"."transport" IN ('api','web','unknown') AND "partner"."event"."profile" IN ('direct','partner','unknown')
    AND ("partner"."event"."profile"<>'direct' OR ("partner"."event"."mode"='classic' AND "partner"."event"."transport"='api'))
    AND (("partner"."event"."transport"<>'unknown' AND "partner"."event"."profile"<>'unknown') OR "partner"."event"."outcome"='unknown')
    AND "partner"."event"."outcome" IN ('pending','processed','failed','unknown') AND ("partner"."event"."code_id" IS NULL OR "partner"."event"."referral_id" IS NOT NULL)),
	CONSTRAINT "event_shape" CHECK ((("partner"."event"."mode"='classic' AND ("partner"."event"."metadata" IS NULL OR
      (jsonb_typeof("partner"."event"."metadata")='object' AND NOT ("partner"."event"."metadata" ?| ARRAY['orderAmountMinor','referralSnapshot'])
       AND (NOT ("partner"."event"."metadata" ? 'schemaVersion') OR "partner"."event"."metadata"->'schemaVersion'='1'::jsonb)))
      AND ("partner"."event"."outcome"='unknown' OR (jsonb_typeof("partner"."event"."rule_snapshot")='object' AND "partner"."event"."rule_snapshot" ? 'revision'
        AND jsonb_typeof("partner"."event"."rule_snapshot"->'rules')='array'))) OR
    ("partner"."event"."mode"='frozen' AND "partner"."event"."transport" IN ('api','unknown') AND "partner"."event"."outcome" IN ('processed','unknown')
      AND num_nonnulls("partner"."event"."program_id","partner"."event"."participant_id","partner"."event"."referral_id","partner"."event"."code_id","partner"."event"."occurred_at","partner"."event"."business_key")=6
      AND "partner"."event"."metadata"->'schemaVersion'='2'::jsonb AND "partner"."event"."metadata"->>'source'='api'
      AND "partner"."event"."metadata"->>'orderId'="partner"."event"."business_key" AND "partner"."event"."metadata"#>'{referralSnapshot,schemaVersion}'='1'::jsonb
      AND "partner"."event"."metadata"#>'{referralSnapshot,calculationVersion}'='1'::jsonb) OR
    ("partner"."event"."mode"='offer' AND "partner"."event"."transport"='api' AND "partner"."event"."profile"='partner' AND "partner"."event"."outcome"='processed' AND "partner"."event"."status"='processed'
      AND num_nonnulls("partner"."event"."program_id","partner"."event"."participant_id","partner"."event"."referral_id","partner"."event"."code_id","partner"."event"."occurred_at","partner"."event"."business_key")=6
      AND "partner"."event"."metadata"->'schemaVersion'='3'::jsonb AND "partner"."event"."metadata"->>'source'='api'
      AND "partner"."event"."metadata"->>'invoiceId'="partner"."event"."business_key" AND "partner"."event"."metadata"->>'currency'='RUB'
      AND "partner"."event"."metadata"->>'paidMinor' ~ '^[1-9][0-9]*$' AND jsonb_typeof("partner"."event"."rule_snapshot"->'rules')='array')) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "partner"."event_definition" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"config" jsonb,
	CONSTRAINT "event_definition_type_unique" UNIQUE("type")
);
--> statement-breakpoint
CREATE TABLE "partner"."event_status_history" (
	"project_id" text NOT NULL,
	"event_id" text NOT NULL,
	"revision" integer NOT NULL,
	"actor_id" text NOT NULL,
	"from_status" text NOT NULL,
	"to_status" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "event_status_history_project_id_event_id_revision_pk" PRIMARY KEY("project_id","event_id","revision"),
	CONSTRAINT "history_transition" CHECK ("partner"."event_status_history"."revision">0 AND "partner"."event_status_history"."from_status"<>"partner"."event_status_history"."to_status"
    AND "partner"."event_status_history"."to_status" IN ('pending','processed','failed') AND btrim("partner"."event_status_history"."reason")<>'')
);
--> statement-breakpoint
CREATE TABLE "partner"."first_claim" (
	"project_id" text NOT NULL,
	"buyer_id" text NOT NULL,
	"event_id" text NOT NULL,
	"first_paid_only" boolean DEFAULT true NOT NULL,
	CONSTRAINT "first_claim_project_id_buyer_id_pk" PRIMARY KEY("project_id","buyer_id"),
	CONSTRAINT "first_claim_only" CHECK ("partner"."first_claim"."first_paid_only")
);
--> statement-breakpoint
CREATE TABLE "partner"."identity" (
	"project_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"kind" text NOT NULL,
	"origin" text NOT NULL,
	"external_id" text NOT NULL,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "identity_project_id_origin_kind_external_id_pk" PRIMARY KEY("project_id","origin","kind","external_id"),
	CONSTRAINT "identity_binding" UNIQUE("project_id","participant_id","origin"),
	CONSTRAINT "identity_origin" CHECK (btrim("partner"."identity"."external_id")<>'' AND "partner"."identity"."kind" IN ('individual','group') AND (
    ("partner"."identity"."origin"='tenant' AND "partner"."identity"."kind"='group' AND "partner"."identity"."user_id" IS NULL) OR
    ("partner"."identity"."origin"='console' AND "partner"."identity"."kind"='individual' AND "partner"."identity"."user_id" IS NOT NULL) OR
    ("partner"."identity"."origin"='classic' AND "partner"."identity"."user_id" IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "partner"."landing_grant" (
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"recipient" text NOT NULL,
	"destination_origin" text NOT NULL,
	"display_name" boolean DEFAULT false NOT NULL,
	"email_proof_ref" text,
	"proof_ref" text NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "landing_grant_project_id_program_id_participant_id_recipient_pk" PRIMARY KEY("project_id","program_id","participant_id","recipient"),
	CONSTRAINT "landing_proof" CHECK (btrim("partner"."landing_grant"."proof_ref")<>'' AND btrim("partner"."landing_grant"."recipient")<>'' AND isfinite("partner"."landing_grant"."valid_until") AND
    ("partner"."landing_grant"."email_proof_ref" IS NULL OR (btrim("partner"."landing_grant"."email_proof_ref")<>'' AND "partner"."landing_grant"."email_proof_ref"<>"partner"."landing_grant"."proof_ref")))
);
--> statement-breakpoint
CREATE TABLE "partner"."link" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"product_slug" text NOT NULL,
	"slug" text NOT NULL,
	"normalized_slug" text GENERATED ALWAYS AS (lower(slug)) STORED,
	"code_id" text NOT NULL,
	"destination" text NOT NULL,
	CONSTRAINT "link_exact_old_product" UNIQUE("product_slug","normalized_slug")
);
--> statement-breakpoint
CREATE TABLE "partner"."offer_admission" (
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"terms_id" text NOT NULL,
	"evidence" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "offer_admission_project_id_program_id_terms_id_pk" PRIMARY KEY("project_id","program_id","terms_id"),
	CONSTRAINT "offer_admission_evidence" CHECK (btrim("partner"."offer_admission"."evidence")<>'')
);
--> statement-breakpoint
CREATE TABLE "partner"."order_evidence" (
	"project_id" text NOT NULL,
	"order_id" text NOT NULL,
	"program_id" text NOT NULL,
	"version" integer NOT NULL,
	"external_id" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	"evidence" text NOT NULL,
	CONSTRAINT "order_evidence_project_id_order_id_pk" PRIMARY KEY("project_id","order_id"),
	CONSTRAINT "order_evidence_shape" CHECK ((btrim("partner"."order_evidence"."evidence")<>'' AND btrim("partner"."order_evidence"."external_id")<>'' AND btrim("partner"."order_evidence"."order_id")<>''
    AND "partner"."order_evidence"."snapshot"#>>'{attribution,productId}'="partner"."order_evidence"."project_id" AND "partner"."order_evidence"."snapshot"#>>'{attribution,programId}'="partner"."order_evidence"."program_id"
    AND ("partner"."order_evidence"."snapshot"->>'acceptedAt')::timestamptz<="partner"."order_evidence"."closed_at") IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "partner"."owner" (
	"project_id" text NOT NULL,
	"user_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"kind" text DEFAULT 'individual' NOT NULL,
	"verified_by" text NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	"evidence" text,
	CONSTRAINT "owner_project_id_user_id_pk" PRIMARY KEY("project_id","user_id"),
	CONSTRAINT "owner_participant" UNIQUE("project_id","participant_id"),
	CONSTRAINT "owner_binding" UNIQUE("project_id","user_id","participant_id"),
	CONSTRAINT "owner_person" CHECK ("partner"."owner"."kind"='individual' AND ("partner"."owner"."evidence" IS NULL OR btrim("partner"."owner"."evidence")<>''))
);
--> statement-breakpoint
CREATE TABLE "partner"."program" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"template_id" text NOT NULL,
	"name" text NOT NULL,
	"mode" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"start_date" timestamp with time zone,
	"end_date" timestamp with time zone,
	"status" text NOT NULL,
	"config" jsonb,
	"self_service" boolean DEFAULT false NOT NULL,
	"server_tracking" boolean DEFAULT false NOT NULL,
	"approved_economics" jsonb,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	CONSTRAINT "program_scope" UNIQUE("project_id","id"),
	CONSTRAINT "program_template_slot" UNIQUE("project_id","template_id"),
	CONSTRAINT "program_version" CHECK ("partner"."program"."mode" IN ('classic','frozen','offer') AND "partner"."program"."version">0 AND "partner"."program"."revision">0),
	CONSTRAINT "program_review" CHECK (num_nonnulls("partner"."program"."approved_economics","partner"."program"."approved_by","partner"."program"."approved_at") IN (0,3)
    AND ("partner"."program"."approved_economics" IS NULL OR jsonb_typeof("partner"."program"."approved_economics")='object'))
);
--> statement-breakpoint
CREATE TABLE "partner"."program_review" (
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"version" integer NOT NULL,
	"approved_by" text NOT NULL,
	"approved_at" timestamp with time zone NOT NULL,
	"start_date" timestamp with time zone,
	"end_date" timestamp with time zone,
	"digest" text NOT NULL,
	"economics" jsonb NOT NULL,
	"reward_config" jsonb NOT NULL,
	"effective_rules" jsonb NOT NULL,
	"confirmation" jsonb NOT NULL,
	CONSTRAINT "program_review_project_id_program_id_version_pk" PRIMARY KEY("project_id","program_id","version"),
	CONSTRAINT "review_valid" CHECK ("partner"."program_review"."version">0 AND "partner"."program_review"."digest" ~ '^[0-9a-f]{64}$' AND
    jsonb_typeof("partner"."program_review"."economics")='object' AND jsonb_typeof("partner"."program_review"."reward_config")='object' AND
    jsonb_typeof("partner"."program_review"."effective_rules")='array' AND jsonb_typeof("partner"."program_review"."confirmation")='object')
);
--> statement-breakpoint
CREATE TABLE "partner"."project_policy" (
	"project_id" text PRIMARY KEY NOT NULL,
	"ingress" text NOT NULL,
	"customer_kind" text NOT NULL,
	"mixed_evidence" text,
	"custom_definition_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"landing_origins" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "policy_customer_kind" CHECK ("partner"."project_policy"."customer_kind" IN ('individual','group')),
	CONSTRAINT "policy_ingress" CHECK (("partner"."project_policy"."ingress"='partner' AND "partner"."project_policy"."mixed_evidence" IS NULL) OR
    ("partner"."project_policy"."ingress"='mixed' AND "partner"."project_policy"."mixed_evidence" IS NOT NULL AND btrim("partner"."project_policy"."mixed_evidence")<>''))
);
--> statement-breakpoint
CREATE TABLE "partner"."purchase" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"source_namespace_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"external_resource_id" text NOT NULL,
	"event_id" text NOT NULL,
	"program_id" text,
	"buyer_id" text,
	"mode" text NOT NULL,
	"paid_minor" bigint,
	"currency" text,
	"first_paid_only" boolean DEFAULT false NOT NULL,
	CONSTRAINT "purchase_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "purchase_event" UNIQUE("project_id","event_id"),
	CONSTRAINT "purchase_first_target" UNIQUE("project_id","buyer_id","event_id","first_paid_only"),
	CONSTRAINT "purchase_shape" CHECK ("partner"."purchase"."resource_type"=CASE WHEN "partner"."purchase"."mode"='offer' THEN 'invoice' ELSE 'order' END
    AND btrim("partner"."purchase"."external_resource_id")<>'' AND (
    ("partner"."purchase"."mode"='classic' AND NOT "partner"."purchase"."first_paid_only") OR ("partner"."purchase"."mode" IN ('frozen','offer') AND "partner"."purchase"."program_id" IS NOT NULL
      AND "partner"."purchase"."buyer_id" IS NOT NULL AND "partner"."purchase"."paid_minor" IS NOT NULL AND "partner"."purchase"."paid_minor">0
      AND "partner"."purchase"."currency" IS NOT NULL AND "partner"."purchase"."currency" ~ '^[A-Z]{3}$')))
);
--> statement-breakpoint
CREATE TABLE "partner"."purchase_domain" (
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"engine" text NOT NULL,
	"evidence" text NOT NULL,
	CONSTRAINT "purchase_domain_project_id_id_pk" PRIMARY KEY("project_id","id"),
	CONSTRAINT "purchase_domain_verified" CHECK ("partner"."purchase_domain"."engine" IN ('native','partner') AND btrim("partner"."purchase_domain"."id")<>'' AND btrim("partner"."purchase_domain"."evidence")<>'')
);
--> statement-breakpoint
CREATE TABLE "partner"."purchase_scope" (
	"project_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"domain_id" text NOT NULL,
	CONSTRAINT "purchase_scope_project_id_participant_id_pk" PRIMARY KEY("project_id","participant_id")
);
--> statement-breakpoint
CREATE TABLE "partner"."referral" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text,
	"referrer_id" text NOT NULL,
	"external_id" text NOT NULL,
	"code_id" text,
	"applied_code" text,
	"name" text,
	"email" text,
	CONSTRAINT "referral_scope" UNIQUE("project_id","id"),
	CONSTRAINT "referral_program_scope" UNIQUE("project_id","program_id","id"),
	CONSTRAINT "referral_code_scope" UNIQUE("project_id","id","code_id"),
	CONSTRAINT "referral_pair" CHECK (("partner"."referral"."code_id" IS NULL)=("partner"."referral"."applied_code" IS NULL) AND ("partner"."referral"."code_id" IS NULL OR "partner"."referral"."program_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "partner"."reservation" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"terms_id" text NOT NULL,
	"checkout_id" text NOT NULL,
	"buyer_id" text NOT NULL,
	"code_id" text NOT NULL,
	"source_namespace_id" text NOT NULL,
	"invoice_id" text,
	"phase" text NOT NULL,
	"request" jsonb NOT NULL,
	"offer" jsonb NOT NULL,
	"binding" jsonb,
	"closure" jsonb,
	CONSTRAINT "reservation_scope" UNIQUE("project_id","id"),
	CONSTRAINT "reservation_checkout" UNIQUE("project_id","checkout_id"),
	CONSTRAINT "reservation_invoice" UNIQUE("project_id","invoice_id"),
	CONSTRAINT "reservation_shape" CHECK (("partner"."reservation"."phase" IN ('reserved','bound','consumed','released')
    AND ("partner"."reservation"."phase"='released')=("partner"."reservation"."closure" IS NOT NULL)
    AND ("partner"."reservation"."invoice_id" IS NULL)=("partner"."reservation"."binding" IS NULL)
    AND ("partner"."reservation"."phase"<>'reserved' OR "partner"."reservation"."invoice_id" IS NULL) AND ("partner"."reservation"."phase"<>'bound' OR "partner"."reservation"."invoice_id" IS NOT NULL)
    AND "partner"."reservation"."request"->>'checkoutId'="partner"."reservation"."checkout_id" AND "partner"."reservation"."request"->>'productId'="partner"."reservation"."project_id"
    AND "partner"."reservation"."request"->>'programId'="partner"."reservation"."program_id" AND "partner"."reservation"."request"->>'codeId'="partner"."reservation"."code_id" AND "partner"."reservation"."request"->>'termsId'="partner"."reservation"."terms_id"
    AND "partner"."reservation"."offer"->>'codeId'="partner"."reservation"."code_id" AND "partner"."reservation"."offer"->>'termsId'="partner"."reservation"."terms_id"
    AND ("partner"."reservation"."binding" IS NULL OR ("partner"."reservation"."binding"->>'invoiceId'="partner"."reservation"."invoice_id" AND "partner"."reservation"."binding"->>'reservationId'="partner"."reservation"."id"))) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "partner"."resource_alias" (
	"project_id" text NOT NULL,
	"source_namespace_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"external_resource_id" text NOT NULL,
	"root_type" text NOT NULL,
	"root_id" text NOT NULL,
	"evidence" text NOT NULL,
	CONSTRAINT "resource_alias_pk" PRIMARY KEY("project_id","source_namespace_id","resource_type","external_resource_id"),
	CONSTRAINT "alias_proof" CHECK (btrim("partner"."resource_alias"."evidence")<>'' AND btrim("partner"."resource_alias"."external_resource_id")<>'' AND "partner"."resource_alias"."resource_type" IN ('invoice','order'))
);
--> statement-breakpoint
CREATE TABLE "partner"."resource_owner" (
	"project_id" text NOT NULL,
	"source_namespace_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"external_resource_id" text NOT NULL,
	"engine" text NOT NULL,
	"purchase_id" text,
	"pending_adjustment_id" text,
	"reservation_id" text,
	"application_id" text,
	"native_purchase_id" text GENERATED ALWAYS AS (CASE WHEN engine='native' THEN purchase_id END) STORED,
	"partner_purchase_id" text GENERATED ALWAYS AS (CASE WHEN engine='partner' THEN purchase_id END) STORED,
	CONSTRAINT "resource_owner_pk" PRIMARY KEY("project_id","source_namespace_id","resource_type","external_resource_id"),
	CONSTRAINT "resource_engine" CHECK ("partner"."resource_owner"."engine" IN ('native','partner')
    AND num_nonnulls("partner"."resource_owner"."purchase_id","partner"."resource_owner"."pending_adjustment_id","partner"."resource_owner"."reservation_id","partner"."resource_owner"."application_id")=1
    AND ("partner"."resource_owner"."pending_adjustment_id" IS NULL OR "partner"."resource_owner"."engine"='native')
    AND (num_nonnulls("partner"."resource_owner"."reservation_id","partner"."resource_owner"."application_id")=0 OR ("partner"."resource_owner"."engine"='partner' AND "partner"."resource_owner"."resource_type"='invoice')))
);
--> statement-breakpoint
CREATE TABLE "partner"."rule" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"type" text NOT NULL,
	"config" jsonb NOT NULL,
	"origin" text NOT NULL,
	"priority" integer,
	"is_active" boolean,
	CONSTRAINT "rule_scope" UNIQUE("project_id","program_id","id"),
	CONSTRAINT "rule_origin" CHECK ("partner"."rule"."origin" IN ('template','custom','unresolved'))
);
--> statement-breakpoint
CREATE TABLE "partner"."terms" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"mode" text NOT NULL,
	"version" integer NOT NULL,
	"body" text NOT NULL,
	"effective_rules" jsonb NOT NULL,
	"economics" jsonb NOT NULL,
	"start_date" timestamp with time zone,
	"end_date" timestamp with time zone,
	"fingerprint" text NOT NULL,
	"source_edition" jsonb,
	"published_by" text NOT NULL,
	CONSTRAINT "terms_scope" UNIQUE("project_id","program_id","id"),
	CONSTRAINT "terms_published" CHECK ("partner"."terms"."mode" IN ('classic','frozen','offer') AND "partner"."terms"."version">0
    AND length(btrim("partner"."terms"."body")) BETWEEN 200 AND 30000 AND btrim("partner"."terms"."fingerprint")<>''
    AND jsonb_typeof("partner"."terms"."effective_rules")='array' AND jsonb_typeof("partner"."terms"."economics")='object')
);
--> statement-breakpoint
CREATE TABLE "partner"."adjustment" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"source_namespace_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"order_id" text NOT NULL,
	"customer_external_id" text NOT NULL,
	"currency" text NOT NULL,
	"external_operation_id" text NOT NULL,
	"kind" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"evidence_id" text NOT NULL,
	"reverses_external_operation_id" text,
	"state" text NOT NULL,
	"reason" text,
	"receipt_sequence" integer DEFAULT 1 NOT NULL,
	"purchase_id" text,
	"version" integer,
	"application_sequence" integer,
	"policy" text,
	"rounding_policy" text,
	"original_paid_minor" bigint,
	"remaining_paid_minor" bigint,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds',clock_timestamp()) NOT NULL,
	"applied_at" timestamp with time zone,
	CONSTRAINT "adjustment_fact" UNIQUE("project_id","source_namespace_id","external_operation_id"),
	CONSTRAINT "adjustment_sequence" UNIQUE("project_id","purchase_id","application_sequence"),
	CONSTRAINT "adjustment_currency" UNIQUE("project_id","id","currency"),
	CONSTRAINT "adjustment_resource" UNIQUE("project_id","source_namespace_id","resource_type","order_id","receipt_sequence"),
	CONSTRAINT "adjustment_request" CHECK ("partner"."adjustment"."resource_type" IN ('order','invoice') AND "partner"."adjustment"."amount_minor">0 AND isfinite("partner"."adjustment"."occurred_at")
    AND "partner"."adjustment"."currency" IN ('USD','GBP','EUR','RUB') AND "partner"."adjustment"."order_id" ~ '[^[:space:]]' AND "partner"."adjustment"."customer_external_id" ~ '[^[:space:]]'
    AND "partner"."adjustment"."evidence_id" ~ '[^[:space:]]' AND "partner"."adjustment"."external_operation_id" ~ '[^[:space:]]'
    AND (("partner"."adjustment"."kind"='restoration' AND "partner"."adjustment"."reverses_external_operation_id" ~ '[^[:space:]]'
      AND "partner"."adjustment"."reverses_external_operation_id"<>"partner"."adjustment"."external_operation_id") OR
      ("partner"."adjustment"."kind" IN ('refund','dispute_loss','cancellation') AND "partner"."adjustment"."reverses_external_operation_id" IS NULL)) IS TRUE),
	CONSTRAINT "adjustment_result" CHECK ((("partner"."adjustment"."state" IN ('pending','review') AND "partner"."adjustment"."reason" ~ '[^[:space:]]' AND
    num_nonnulls("partner"."adjustment"."policy","partner"."adjustment"."rounding_policy","partner"."adjustment"."application_sequence","partner"."adjustment"."original_paid_minor","partner"."adjustment"."remaining_paid_minor","partner"."adjustment"."version","partner"."adjustment"."applied_at")=0)
    OR ("partner"."adjustment"."state"='applied' AND "partner"."adjustment"."reason" IS NULL AND "partner"."adjustment"."purchase_id" IS NOT NULL AND "partner"."adjustment"."version">0 AND "partner"."adjustment"."applied_at" IS NOT NULL
      AND "partner"."adjustment"."policy"='proportional' AND "partner"."adjustment"."rounding_policy"='half_up' AND "partner"."adjustment"."application_sequence">0 AND "partner"."adjustment"."original_paid_minor">0
      AND "partner"."adjustment"."remaining_paid_minor" BETWEEN 0 AND "partner"."adjustment"."original_paid_minor")) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "partner"."adjustment_admission" (
	"project_id" text NOT NULL,
	"program_id" text NOT NULL,
	"version" integer NOT NULL,
	"policy" text NOT NULL,
	"evidence" text NOT NULL,
	"allow_setoff" boolean DEFAULT false NOT NULL,
	CONSTRAINT "adjustment_admission_project_id_program_id_version_pk" PRIMARY KEY("project_id","program_id","version"),
	CONSTRAINT "adjustment_policy" CHECK ("partner"."adjustment_admission"."policy"='proportional' AND "partner"."adjustment_admission"."evidence" ~ '[^[:space:]]')
);
--> statement-breakpoint
CREATE TABLE "partner"."commission_decision" (
	"project_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"commission_id" text NOT NULL,
	"currency" text,
	"sequence" integer DEFAULT 1 NOT NULL,
	"status" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds',clock_timestamp()) NOT NULL,
	CONSTRAINT "commission_decision_project_id_commission_id_sequence_pk" PRIMARY KEY("project_id","commission_id","sequence"),
	CONSTRAINT "decision_shape" CHECK ("partner"."commission_decision"."sequence">0 AND "partner"."commission_decision"."status" IN ('pending_disbursal','approved','rejected','disbursed'))
);
--> statement-breakpoint
CREATE TABLE "partner"."commission_delta" (
	"project_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"commission_id" text NOT NULL,
	"adjustment_id" text NOT NULL,
	"currency" text NOT NULL,
	"original_minor" bigint NOT NULL,
	"previous_target_minor" bigint NOT NULL,
	"target_minor" bigint NOT NULL,
	"delta_minor" bigint NOT NULL,
	CONSTRAINT "commission_delta_project_id_commission_id_adjustment_id_pk" PRIMARY KEY("project_id","commission_id","adjustment_id"),
	CONSTRAINT "delta_target" CHECK ("partner"."commission_delta"."original_minor">0 AND "partner"."commission_delta"."previous_target_minor" BETWEEN 0 AND "partner"."commission_delta"."original_minor"
    AND "partner"."commission_delta"."target_minor" BETWEEN 0 AND "partner"."commission_delta"."original_minor" AND "partner"."commission_delta"."delta_minor"="partner"."commission_delta"."target_minor"-"partner"."commission_delta"."previous_target_minor")
);
--> statement-breakpoint
CREATE TABLE "partner"."payout" (
	"project_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"id" text PRIMARY KEY NOT NULL,
	"requested_by" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"recipient" jsonb NOT NULL,
	"currency" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds',clock_timestamp()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds',clock_timestamp()) NOT NULL,
	"assigned_to" text,
	"execution_method" text,
	"provider" text,
	"execution_namespace" text,
	"confirmed_by" text,
	"confirmation_key" text,
	"completed_at" timestamp with time zone,
	"external_reference" text,
	"payment_and_no_refund_verified" boolean,
	"rejected_by" text,
	"reason" text,
	"transfer_not_executed_verified" boolean,
	"import_evidence" text,
	CONSTRAINT "payout_request" UNIQUE("project_id","participant_id","idempotency_key"),
	CONSTRAINT "payout_account" UNIQUE("project_id","participant_id","currency","id"),
	CONSTRAINT "payout_request_shape" CHECK ("partner"."payout"."amount_minor">0 AND "partner"."payout"."currency" IN ('USD','GBP','EUR','RUB') AND
    length("partner"."payout"."idempotency_key") BETWEEN 1 AND 200 AND "partner"."payout"."idempotency_key" ~ '[^[:space:]]' AND "partner"."payout"."updated_at">="partner"."payout"."created_at"
    AND ("partner"."payout"."import_evidence" IS NULL OR "partner"."payout"."import_evidence" ~ '[^[:space:]]')),
	CONSTRAINT "payout_assignment" CHECK ((("partner"."payout"."status" IN ('requested','rejected') AND num_nonnulls("partner"."payout"."assigned_to","partner"."payout"."execution_method","partner"."payout"."provider","partner"."payout"."execution_namespace")=0)
    OR ("partner"."payout"."status" IN ('processing','completed','rejected') AND "partner"."payout"."assigned_to" IS NOT NULL AND "partner"."payout"."execution_method"='manual'
      AND "partner"."payout"."provider"='manual' AND "partner"."payout"."execution_namespace" ~ '[^[:space:]]' AND btrim("partner"."payout"."execution_namespace")="partner"."payout"."execution_namespace")) IS TRUE),
	CONSTRAINT "payout_confirmation" CHECK ((CASE WHEN "partner"."payout"."status"='completed' THEN "partner"."payout"."confirmed_by"="partner"."payout"."assigned_to"
    AND "partner"."payout"."payment_and_no_refund_verified" AND "partner"."payout"."completed_at">="partner"."payout"."created_at" AND "partner"."payout"."completed_at"<="partner"."payout"."updated_at"
    AND length("partner"."payout"."external_reference") BETWEEN 1 AND 200 AND "partner"."payout"."external_reference" ~ '[^[:space:]]'
    AND "partner"."payout"."external_reference"=btrim("partner"."payout"."external_reference") AND length("partner"."payout"."confirmation_key") BETWEEN 1 AND 200
    AND "partner"."payout"."confirmation_key" ~ '[^[:space:]]' ELSE num_nonnulls("partner"."payout"."confirmed_by","partner"."payout"."confirmation_key","partner"."payout"."completed_at",
      "partner"."payout"."external_reference","partner"."payout"."payment_and_no_refund_verified")=0 END) IS TRUE),
	CONSTRAINT "payout_rejection" CHECK ((CASE WHEN "partner"."payout"."status"='rejected' THEN "partner"."payout"."rejected_by" IS NOT NULL
    AND length("partner"."payout"."reason") BETWEEN 1 AND 500 AND "partner"."payout"."reason" ~ '[^[:space:]]' AND "partner"."payout"."reason"=btrim("partner"."payout"."reason")
    AND "partner"."payout"."transfer_not_executed_verified" IS NOT NULL AND ("partner"."payout"."assigned_to" IS NULL OR
      ("partner"."payout"."transfer_not_executed_verified" AND "partner"."payout"."rejected_by"="partner"."payout"."assigned_to"))
    ELSE num_nonnulls("partner"."payout"."rejected_by","partner"."payout"."reason","partner"."payout"."transfer_not_executed_verified")=0 END) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "partner"."payout_action" (
	"project_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"payout_id" text NOT NULL,
	"currency" text NOT NULL,
	"sequence" integer NOT NULL,
	"actor_id" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"evidence" jsonb NOT NULL,
	CONSTRAINT "payout_action_project_id_payout_id_sequence_pk" PRIMARY KEY("project_id","payout_id","sequence"),
	CONSTRAINT "payout_transition" UNIQUE("project_id","payout_id","status"),
	CONSTRAINT "action_shape" CHECK (jsonb_typeof("partner"."payout_action"."evidence")='object' AND (("partner"."payout_action"."status"='requested' AND "partner"."payout_action"."sequence"=1)
    OR ("partner"."payout_action"."status"='processing' AND "partner"."payout_action"."sequence"=2) OR ("partner"."payout_action"."status"='rejected' AND "partner"."payout_action"."sequence" IN (2,3))
    OR ("partner"."payout_action"."status"='completed' AND "partner"."payout_action"."sequence"=3)))
);
--> statement-breakpoint
CREATE TABLE "partner"."payout_recipient" (
	"project_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"recipient" jsonb NOT NULL,
	CONSTRAINT "payout_recipient_project_id_participant_id_pk" PRIMARY KEY("project_id","participant_id")
);
--> statement-breakpoint
ALTER TABLE "partner"."acceptance" ADD CONSTRAINT "acceptance_owner_fk" FOREIGN KEY ("project_id","user_id","participant_id") REFERENCES "partner"."owner"("project_id","user_id","participant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."acceptance" ADD CONSTRAINT "acceptance_terms_fk" FOREIGN KEY ("project_id","program_id","terms_id") REFERENCES "partner"."terms"("project_id","program_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."account_state" ADD CONSTRAINT "account_state_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."application" ADD CONSTRAINT "application_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."application" ADD CONSTRAINT "application_reservation_fk" FOREIGN KEY ("project_id","reservation_id") REFERENCES "partner"."reservation"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."application" ADD CONSTRAINT "application_purchase_fk" FOREIGN KEY ("project_id","purchase_id") REFERENCES "partner"."purchase"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."code" ADD CONSTRAINT "code_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."code" ADD CONSTRAINT "code_participant_fk" FOREIGN KEY ("project_id","participant_id") REFERENCES "public"."participant"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."commission" ADD CONSTRAINT "commission_participant_fk" FOREIGN KEY ("project_id","participant_id") REFERENCES "public"."participant"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."commission" ADD CONSTRAINT "commission_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."commission" ADD CONSTRAINT "commission_rule_fk" FOREIGN KEY ("project_id","program_id","rule_id") REFERENCES "partner"."rule"("project_id","program_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."commission" ADD CONSTRAINT "commission_event_fk" FOREIGN KEY ("project_id","program_id","event_id") REFERENCES "partner"."event"("project_id","program_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."console_admission" ADD CONSTRAINT "console_admission_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event" ADD CONSTRAINT "event_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event" ADD CONSTRAINT "event_definition_id_event_definition_id_fk" FOREIGN KEY ("definition_id") REFERENCES "partner"."event_definition"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event" ADD CONSTRAINT "event_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event" ADD CONSTRAINT "event_participant_fk" FOREIGN KEY ("project_id","participant_id") REFERENCES "public"."participant"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event" ADD CONSTRAINT "event_referral_fk" FOREIGN KEY ("project_id","referral_id") REFERENCES "partner"."referral"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event" ADD CONSTRAINT "event_referral_program_fk" FOREIGN KEY ("project_id","program_id","referral_id") REFERENCES "partner"."referral"("project_id","program_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event" ADD CONSTRAINT "event_referral_code_fk" FOREIGN KEY ("project_id","referral_id","code_id") REFERENCES "partner"."referral"("project_id","id","code_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event_status_history" ADD CONSTRAINT "event_status_history_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."event_status_history" ADD CONSTRAINT "history_event_fk" FOREIGN KEY ("project_id","event_id") REFERENCES "partner"."event"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."first_claim" ADD CONSTRAINT "claim_payment_fk" FOREIGN KEY ("project_id","buyer_id","event_id","first_paid_only") REFERENCES "partner"."purchase"("project_id","buyer_id","event_id","first_paid_only") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."identity" ADD CONSTRAINT "identity_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."identity" ADD CONSTRAINT "identity_native_fk" FOREIGN KEY ("project_id","participant_id","kind") REFERENCES "public"."participant"("project_id","id","kind") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."identity" ADD CONSTRAINT "identity_console_owner_fk" FOREIGN KEY ("project_id","user_id","participant_id") REFERENCES "partner"."owner"("project_id","user_id","participant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."landing_grant" ADD CONSTRAINT "landing_grant_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."landing_grant" ADD CONSTRAINT "landing_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."landing_grant" ADD CONSTRAINT "landing_participant_fk" FOREIGN KEY ("project_id","participant_id") REFERENCES "public"."participant"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."link" ADD CONSTRAINT "link_code_fk" FOREIGN KEY ("project_id","code_id") REFERENCES "partner"."code"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."offer_admission" ADD CONSTRAINT "offer_admission_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."offer_admission" ADD CONSTRAINT "offer_admission_terms_fk" FOREIGN KEY ("project_id","program_id","terms_id") REFERENCES "partner"."terms"("project_id","program_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."order_evidence" ADD CONSTRAINT "order_review_fk" FOREIGN KEY ("project_id","program_id","version") REFERENCES "partner"."program_review"("project_id","program_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."owner" ADD CONSTRAINT "owner_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."owner" ADD CONSTRAINT "owner_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."owner" ADD CONSTRAINT "owner_verified_by_user_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."owner" ADD CONSTRAINT "owner_person_fk" FOREIGN KEY ("project_id","participant_id","kind") REFERENCES "public"."participant"("project_id","id","kind") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."program" ADD CONSTRAINT "program_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."program" ADD CONSTRAINT "program_approved_by_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."program_review" ADD CONSTRAINT "program_review_approved_by_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."program_review" ADD CONSTRAINT "review_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."project_policy" ADD CONSTRAINT "project_policy_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."purchase" ADD CONSTRAINT "purchase_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."purchase" ADD CONSTRAINT "purchase_event_fk" FOREIGN KEY ("project_id","event_id","mode","external_resource_id") REFERENCES "partner"."event"("project_id","id","mode","business_key") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."purchase" ADD CONSTRAINT "purchase_source_fk" FOREIGN KEY ("project_id","source_namespace_id") REFERENCES "public"."source_namespace"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."purchase" ADD CONSTRAINT "purchase_buyer_fk" FOREIGN KEY ("project_id","buyer_id") REFERENCES "public"."participant"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."purchase" ADD CONSTRAINT "purchase_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."purchase_domain" ADD CONSTRAINT "purchase_domain_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."purchase_scope" ADD CONSTRAINT "scope_domain_fk" FOREIGN KEY ("project_id","domain_id") REFERENCES "partner"."purchase_domain"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."purchase_scope" ADD CONSTRAINT "scope_participant_fk" FOREIGN KEY ("project_id","participant_id") REFERENCES "public"."participant"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."referral" ADD CONSTRAINT "referral_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."referral" ADD CONSTRAINT "referral_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."referral" ADD CONSTRAINT "referral_referrer_fk" FOREIGN KEY ("project_id","referrer_id") REFERENCES "public"."participant"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."referral" ADD CONSTRAINT "referral_code_fk" FOREIGN KEY ("project_id","program_id","referrer_id","code_id","applied_code") REFERENCES "partner"."code"("project_id","program_id","participant_id","id","code") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."reservation" ADD CONSTRAINT "reservation_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."reservation" ADD CONSTRAINT "reservation_terms_fk" FOREIGN KEY ("project_id","program_id","terms_id") REFERENCES "partner"."offer_admission"("project_id","program_id","terms_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."reservation" ADD CONSTRAINT "reservation_code_fk" FOREIGN KEY ("project_id","code_id") REFERENCES "partner"."code"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."reservation" ADD CONSTRAINT "reservation_buyer_fk" FOREIGN KEY ("project_id","buyer_id") REFERENCES "public"."participant"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."reservation" ADD CONSTRAINT "reservation_source_fk" FOREIGN KEY ("project_id","source_namespace_id") REFERENCES "public"."source_namespace"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_alias" ADD CONSTRAINT "resource_alias_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_alias" ADD CONSTRAINT "alias_root_fk" FOREIGN KEY ("project_id","source_namespace_id","root_type","root_id") REFERENCES "partner"."resource_owner"("project_id","source_namespace_id","resource_type","external_resource_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_owner" ADD CONSTRAINT "resource_owner_project_id_project_policy_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "partner"."project_policy"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_owner" ADD CONSTRAINT "resource_reservation_fk" FOREIGN KEY ("project_id","reservation_id") REFERENCES "partner"."reservation"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_owner" ADD CONSTRAINT "resource_application_fk" FOREIGN KEY ("project_id","application_id") REFERENCES "partner"."application"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_owner" ADD CONSTRAINT "resource_source_fk" FOREIGN KEY ("project_id","source_namespace_id") REFERENCES "public"."source_namespace"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_owner" ADD CONSTRAINT "resource_native_fk" FOREIGN KEY ("project_id","native_purchase_id") REFERENCES "public"."purchase"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_owner" ADD CONSTRAINT "resource_partner_fk" FOREIGN KEY ("project_id","partner_purchase_id") REFERENCES "partner"."purchase"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."resource_owner" ADD CONSTRAINT "resource_pending_fk" FOREIGN KEY ("project_id","pending_adjustment_id") REFERENCES "public"."purchase_adjustment"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."rule" ADD CONSTRAINT "rule_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."terms" ADD CONSTRAINT "terms_published_by_user_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."terms" ADD CONSTRAINT "terms_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."adjustment" ADD CONSTRAINT "adjustment_source_fk" FOREIGN KEY ("project_id","source_namespace_id") REFERENCES "public"."source_namespace"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."adjustment" ADD CONSTRAINT "adjustment_program_fk" FOREIGN KEY ("project_id","program_id") REFERENCES "partner"."program"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."adjustment" ADD CONSTRAINT "adjustment_purchase_fk" FOREIGN KEY ("project_id","purchase_id") REFERENCES "partner"."purchase"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."adjustment" ADD CONSTRAINT "adjustment_agreement_fk" FOREIGN KEY ("project_id","program_id","version") REFERENCES "partner"."adjustment_admission"("project_id","program_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."adjustment_admission" ADD CONSTRAINT "adjustment_review_fk" FOREIGN KEY ("project_id","program_id","version") REFERENCES "partner"."program_review"("project_id","program_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."commission_decision" ADD CONSTRAINT "commission_decision_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."commission_delta" ADD CONSTRAINT "delta_adjustment_fk" FOREIGN KEY ("project_id","adjustment_id","currency") REFERENCES "partner"."adjustment"("project_id","id","currency") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."payout" ADD CONSTRAINT "payout_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."payout" ADD CONSTRAINT "payout_assigned_to_user_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."payout" ADD CONSTRAINT "payout_confirmed_by_user_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."payout" ADD CONSTRAINT "payout_rejected_by_user_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."payout" ADD CONSTRAINT "payout_owner_fk" FOREIGN KEY ("project_id","requested_by","participant_id") REFERENCES "partner"."owner"("project_id","user_id","participant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."payout_action" ADD CONSTRAINT "payout_action_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."payout_action" ADD CONSTRAINT "action_payout_fk" FOREIGN KEY ("project_id","participant_id","currency","payout_id") REFERENCES "partner"."payout"("project_id","participant_id","currency","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner"."payout_recipient" ADD CONSTRAINT "recipient_owner_fk" FOREIGN KEY ("project_id","participant_id") REFERENCES "partner"."owner"("project_id","participant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "code_by_owner" ON "partner"."code" USING btree ("project_id","participant_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "commission_owner_range" ON "partner"."commission" USING btree ("project_id","participant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "event_range" ON "partner"."event" USING btree ("project_id","occurred_at","id");--> statement-breakpoint
CREATE INDEX "event_code_range" ON "partner"."event" USING btree ("project_id","code_id","occurred_at");--> statement-breakpoint
CREATE INDEX "owner_memberships" ON "partner"."owner" USING btree ("user_id","project_id");--> statement-breakpoint
CREATE INDEX "referral_customer" ON "partner"."referral" USING btree ("project_id","external_id","program_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reservation_usage" ON "partner"."reservation" USING btree ("project_id","buyer_id","code_id") WHERE "partner"."reservation"."phase"<>'released';--> statement-breakpoint
CREATE INDEX "terms_publication" ON "partner"."terms" USING btree ("project_id","program_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "payout_execution" ON "partner"."payout" USING btree ("execution_namespace","provider","external_reference") WHERE "partner"."payout"."status"='completed';