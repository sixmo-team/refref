-- Custom extension migration, after the generated partner schema. Only the
-- triggers explicitly qualified ON public.* below extend the upstream tables.
CREATE FUNCTION partner.immutable_fact() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Cannot change accepted partner %', TG_TABLE_NAME USING ERRCODE='23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER immutable_definition BEFORE UPDATE OR DELETE ON partner.event_definition FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_domain BEFORE UPDATE OR DELETE ON partner.purchase_domain FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_scope BEFORE UPDATE OR DELETE ON partner.purchase_scope FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_owner BEFORE UPDATE OR DELETE ON partner.owner FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_identity BEFORE UPDATE OR DELETE ON partner.identity FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_order_evidence BEFORE UPDATE OR DELETE ON partner.order_evidence FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_review BEFORE UPDATE OR DELETE ON partner.program_review FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_terms BEFORE UPDATE OR DELETE ON partner.terms FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_acceptance BEFORE UPDATE OR DELETE ON partner.acceptance FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_referral BEFORE UPDATE OR DELETE ON partner.referral FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON partner.event_status_history FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_payment BEFORE UPDATE OR DELETE ON partner.purchase FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_claim BEFORE UPDATE OR DELETE ON partner.first_claim FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_commission BEFORE UPDATE OR DELETE ON partner.commission FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_alias BEFORE UPDATE OR DELETE ON partner.resource_alias FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER immutable_link BEFORE UPDATE OR DELETE ON partner.link FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER retain_policy BEFORE DELETE ON partner.project_policy FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER retain_rule BEFORE DELETE ON partner.rule FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER retain_code BEFORE DELETE ON partner.code FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER retain_key BEFORE DELETE ON partner.code_key FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE TRIGGER retain_key_owner BEFORE UPDATE ON partner.code_key FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE FUNCTION partner.guard_edit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.project_id,NEW.id,NEW.created_at) IS DISTINCT FROM (OLD.project_id,OLD.id,OLD.created_at) THEN
    RAISE EXCEPTION 'Cannot move a partner record' USING ERRCODE='23514';
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'program' THEN
      IF NEW.revision<>OLD.revision+1 OR NEW.version<OLD.version THEN
        RAISE EXCEPTION 'Invalid program revision' USING ERRCODE='23514';
      END IF;
    WHEN 'rule' THEN
      IF NEW.program_id IS DISTINCT FROM OLD.program_id THEN
        RAISE EXCEPTION 'Cannot move a rule' USING ERRCODE='23514';
      END IF;
    WHEN 'code' THEN
      IF (to_jsonb(NEW)-ARRAY['is_active','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['is_active','updated_at']) THEN
        RAISE EXCEPTION 'Code attribution is permanent' USING ERRCODE='23514';
      END IF;
  END CASE;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_program BEFORE UPDATE ON partner.program FOR EACH ROW EXECUTE FUNCTION partner.guard_edit();
--> statement-breakpoint
CREATE TRIGGER guard_rule BEFORE UPDATE ON partner.rule FOR EACH ROW EXECUTE FUNCTION partner.guard_edit();
--> statement-breakpoint
CREATE TRIGGER guard_code BEFORE UPDATE ON partner.code FOR EACH ROW EXECUTE FUNCTION partner.guard_edit();
--> statement-breakpoint
-- A rekey and a protected mapping must observe each other. Use the same
-- participant row for both; an old alias alone is never evidence of ownership.
CREATE FUNCTION partner.guard_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.participant p WHERE p.project_id=NEW.project_id AND p.id=NEW.participant_id
    AND p.kind=NEW.kind AND p.external_id=NEW.external_id FOR UPDATE) THEN
    RAISE EXCEPTION 'Unknown native participant binding' USING ERRCODE='23503';
  END IF;
  IF NEW.origin IN ('tenant','console') AND EXISTS (SELECT FROM public.participant_rekey r
    WHERE r.project_id=NEW.project_id AND r.participant_id=NEW.participant_id AND r.previous_external_id=NEW.external_id) THEN
    RAISE EXCEPTION 'Cannot protect a retiring identity' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_identity BEFORE INSERT ON partner.identity FOR EACH ROW EXECUTE FUNCTION partner.guard_identity();
--> statement-breakpoint
CREATE FUNCTION partner.guard_rekey() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.participant p WHERE p.project_id=NEW.project_id AND p.id=NEW.participant_id FOR UPDATE;
  IF EXISTS (SELECT FROM partner.identity i WHERE i.project_id=NEW.project_id
    AND i.participant_id=NEW.participant_id AND i.origin IN ('tenant','console')) THEN
    RAISE EXCEPTION 'Protected partner external ID' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER partner_guard_rekey BEFORE INSERT ON public.participant_rekey FOR EACH ROW EXECUTE FUNCTION partner.guard_rekey();
--> statement-breakpoint
-- A single key marks an engine, not one code. Native A and a remain distinct
-- codes; any number of native spellings compete against one partner spelling.
CREATE FUNCTION partner.reserve_code() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE reserved_engine text;
BEGIN
  INSERT INTO partner.code_key AS k (normalized,engine)
    VALUES (lower(NEW.code COLLATE "C"),CASE TG_TABLE_SCHEMA WHEN 'public' THEN 'native' ELSE 'partner' END)
    ON CONFLICT (normalized) DO UPDATE SET engine=EXCLUDED.engine WHERE k.engine=EXCLUDED.engine
    RETURNING k.engine INTO reserved_engine;
  IF reserved_engine IS NULL THEN
    RAISE EXCEPTION 'Code reserved by the other engine' USING ERRCODE='23505', CONSTRAINT='code_key_pkey';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER partner_reserve_code AFTER INSERT ON public.referral_code FOR EACH ROW EXECUTE FUNCTION partner.reserve_code();
--> statement-breakpoint
CREATE TRIGGER reserve_code AFTER INSERT ON partner.code FOR EACH ROW EXECUTE FUNCTION partner.reserve_code();
--> statement-breakpoint
-- CREATE TRIGGER holds the write lock through the backfill and commit.
INSERT INTO partner.code_key (normalized,engine)
  SELECT DISTINCT lower(code COLLATE "C"),'native' FROM public.referral_code;
--> statement-breakpoint
CREATE FUNCTION partner.guard_event_input() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  event_type text;
  ref partner.referral%ROWTYPE;
  attribution jsonb;
BEGIN
  SELECT d.type INTO event_type FROM partner.event_definition d WHERE d.id=NEW.definition_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown event definition' USING ERRCODE='23503'; END IF;
  IF NEW.status_revision<>0 OR (current_user IN ('refref_app','refref_demo','local_app') AND NEW.outcome='unknown') THEN
    RAISE EXCEPTION 'Unproven event provenance' USING ERRCODE='23514';
  END IF;
  IF event_type NOT IN ('signup','purchase') AND NOT EXISTS (SELECT FROM partner.project_policy p
      WHERE p.project_id=NEW.project_id AND NEW.definition_id=ANY(p.custom_definition_ids)) THEN
    RAISE EXCEPTION 'Event definition is not enabled for project' USING ERRCODE='23514';
  END IF;
  IF NEW.referral_id IS NOT NULL THEN
    SELECT * INTO ref FROM partner.referral r WHERE r.project_id=NEW.project_id AND r.id=NEW.referral_id;
    IF NOT FOUND OR ref.code_id IS DISTINCT FROM NEW.code_id OR
       (NEW.program_id IS NOT NULL AND ref.program_id IS DISTINCT FROM NEW.program_id) THEN
      RAISE EXCEPTION 'Mismatched event referral' USING ERRCODE='23503';
    END IF;
    IF event_type='signup' AND NEW.program_id IS NULL AND ref.program_id IS NOT NULL
      AND NEW.profile='partner' AND NEW.transport='api' AND NEW.outcome<>'unknown' THEN
      RAISE EXCEPTION 'Partner signup requires the referral program' USING ERRCODE='23514';
    END IF;
    IF NEW.participant_id IS NOT NULL AND (NEW.participant_id=ref.referrer_id OR NOT EXISTS (
      SELECT FROM public.participant p WHERE p.project_id=NEW.project_id AND p.id=NEW.participant_id
        AND (p.external_id=ref.external_id OR EXISTS (SELECT FROM public.participant_rekey k
          WHERE k.project_id=p.project_id AND k.participant_id=p.id AND k.previous_external_id=ref.external_id)))) THEN
      RAISE EXCEPTION 'Referral does not belong to this participant' USING ERRCODE='23503';
    END IF;
  END IF;
  IF NEW.mode='offer' THEN
    IF event_type<>'purchase' OR NOT EXISTS (
      SELECT FROM partner.reservation r WHERE r.project_id=NEW.project_id AND r.id=NEW.metadata->>'reservationId'
        AND r.phase='bound' AND r.invoice_id=NEW.business_key AND r.buyer_id=NEW.participant_id
        AND r.program_id=NEW.program_id AND r.code_id=NEW.code_id AND r.terms_id=NEW.metadata->>'termsId'
        AND r.request->>'customerExternalId'=ref.external_id AND r.offer->>'canonicalCode'=ref.applied_code
        AND r.offer->>'referrerParticipantId'=ref.referrer_id AND r.binding->>'agreedMinor'=NEW.metadata->>'paidMinor'
        AND coalesce(r.offer#>'{commission,rules}','[]'::jsonb)=NEW.rule_snapshot->'rules') THEN
      RAISE EXCEPTION 'No matching bound invoice' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.mode='frozen' THEN
    attribution := NEW.metadata#>'{referralSnapshot,attribution}';
    IF event_type<>'purchase' OR (attribution->>'productId',attribution->>'programId',attribution->>'codeId',
        attribution->>'codeValue',attribution->>'referrerParticipantId') IS DISTINCT FROM
        (NEW.project_id,NEW.program_id,NEW.code_id,ref.applied_code,ref.referrer_id) THEN
      RAISE EXCEPTION 'Frozen attribution does not match referral' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.outcome<>'unknown' THEN
    IF event_type='purchase' AND (NEW.business_key IS NULL OR btrim(NEW.business_key)=''
      OR NEW.metadata->>'orderId' IS DISTINCT FROM NEW.business_key) THEN
      RAISE EXCEPTION 'A classic purchase requires its order ID' USING ERRCODE='23514';
    END IF;
    IF NEW.transport='api' AND (event_type NOT IN ('signup','purchase') OR
      (event_type='signup' AND NEW.participant_id IS NULL) OR
      (event_type='purchase' AND jsonb_typeof(NEW.metadata->'orderAmount') IS DISTINCT FROM 'number')) THEN
      RAISE EXCEPTION 'Invalid classic API facts' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_event_input BEFORE INSERT ON partner.event FOR EACH ROW EXECUTE FUNCTION partner.guard_event_input();
--> statement-breakpoint
-- A worker may finish (or fail) a known V1 event once. A failed operation may
-- finish on exact replay. Only a new history row can change the visible status.
CREATE FUNCTION partner.guard_event_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- PostgreSQL calculates the stored invoice flag AFTER BEFORE triggers.
  -- Its sole input (mode) remains immutable.
  IF TG_OP='DELETE' OR OLD.mode<>'classic' OR OLD.outcome='unknown' OR
    (to_jsonb(NEW)-ARRAY['outcome','status','status_revision','updated_at','invoice']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['outcome','status','status_revision','updated_at','invoice']) THEN
    RAISE EXCEPTION 'Accepted event facts are immutable' USING ERRCODE='23514';
  END IF;
  IF (NEW.status,NEW.status_revision) IS DISTINCT FROM (OLD.status,OLD.status_revision) THEN
    IF NEW.outcome<>OLD.outcome OR NEW.status_revision<>OLD.status_revision+1 OR NOT EXISTS (
      SELECT FROM partner.event_status_history h WHERE h.project_id=OLD.project_id AND h.event_id=OLD.id
        AND h.revision=NEW.status_revision AND h.from_status=OLD.status AND h.to_status=NEW.status) THEN
      RAISE EXCEPTION 'Missing matching audit transition' USING ERRCODE='23514';
    END IF;
  ELSIF NOT ((OLD.outcome='pending' AND NEW.outcome IN ('processed','failed')) OR
             (OLD.outcome='failed' AND NEW.outcome='processed')) THEN
    RAISE EXCEPTION 'Invalid processing transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_event_change BEFORE UPDATE OR DELETE ON partner.event FOR EACH ROW EXECUTE FUNCTION partner.guard_event_change();
--> statement-breakpoint
CREATE FUNCTION partner.apply_status() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE partner.event SET status=NEW.to_status, status_revision=NEW.revision, updated_at=now()
    WHERE project_id=NEW.project_id AND id=NEW.event_id AND status=NEW.from_status AND status_revision=NEW.revision-1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stale event status' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER apply_status AFTER INSERT ON partner.event_status_history FOR EACH ROW EXECUTE FUNCTION partner.apply_status();
--> statement-breakpoint
-- Preserve old rewards without a proven calculation key only on import. An
-- ordinary insert cannot manufacture anonymous credit or reprocess an import.
CREATE FUNCTION partner.guard_commission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  fact partner.event%ROWTYPE;
  referrer text;
BEGIN
  IF current_user IN ('refref_app','refref_demo','local_app') AND (NEW.event_id IS NULL OR NEW.rule_id IS NULL OR NEW.disbursed_at IS NOT NULL
      OR NEW.initial_status NOT IN ('pending_disbursal','approved')) THEN
    RAISE EXCEPTION 'A new commission needs a calculation key' USING ERRCODE='23514';
  END IF;
  IF NEW.event_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO fact FROM partner.event e WHERE e.project_id=NEW.project_id AND e.program_id=NEW.program_id
    AND e.id=NEW.event_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown commission event' USING ERRCODE='23503'; END IF;
  IF fact.outcome='unknown' THEN
    IF current_user IN ('refref_app','refref_demo','local_app') THEN RAISE EXCEPTION 'Unproven history' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  SELECT r.referrer_id INTO referrer FROM partner.referral r WHERE r.project_id=fact.project_id AND r.id=fact.referral_id;
  IF NEW.participant_id IS DISTINCT FROM referrer AND
     (fact.mode IN ('frozen','offer') OR NEW.participant_id IS DISTINCT FROM fact.participant_id) THEN
    RAISE EXCEPTION 'Unrelated commission beneficiary' USING ERRCODE='23503';
  END IF;
  IF fact.mode='offer' AND (NEW.type IS DISTINCT FROM 'cash' OR NEW.currency IS DISTINCT FROM 'RUB'
     OR NEW.initial_status IS DISTINCT FROM 'pending_disbursal' OR NOT EXISTS (
       SELECT FROM jsonb_array_elements(fact.rule_snapshot->'rules') item WHERE item->>'ruleId'=NEW.rule_id
         AND NEW.amount_minor=round((item#>>'{config,reward,amount}')::numeric * CASE item#>>'{config,reward,unit}'
           WHEN 'fixed' THEN 100 WHEN 'percent' THEN (fact.metadata->>'paidMinor')::numeric*0.01 END))) THEN
    RAISE EXCEPTION 'Commission differs from invoice terms' USING ERRCODE='23514';
  END IF;
  IF fact.mode='frozen' AND (NEW.type<>'cash' OR NEW.currency IS DISTINCT FROM fact.metadata->>'currency'
    OR NEW.amount_minor IS NULL OR NEW.amount_minor<0 OR NOT EXISTS (
      SELECT FROM jsonb_array_elements(fact.metadata#>'{referralSnapshot,commission,rules}') r WHERE r->>'ruleId'=NEW.rule_id)) THEN
    RAISE EXCEPTION 'Commission outside the accepted rule set' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_commission BEFORE INSERT ON partner.commission FOR EACH ROW EXECUTE FUNCTION partner.guard_commission();
--> statement-breakpoint
CREATE FUNCTION partner.scope_matches(project text, participant text, expected text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM partner.purchase_scope s JOIN partner.purchase_domain d
    ON (d.project_id,d.id)=(s.project_id,s.domain_id)
    WHERE s.project_id=project AND s.participant_id=participant AND d.engine=expected);
$$;
--> statement-breakpoint
-- The table locks at activation order writers, but a repeatable-read writer
-- may have taken its snapshot before ever touching one of those tables. Lock
-- the Project version published by activation in that case: a stale snapshot
-- must restart (40001), not mistake an invisible policy for native-only.
CREATE FUNCTION partner.current_ingress(project text) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    PERFORM 1 FROM public.project p WHERE p.id=project FOR SHARE;
  END IF;
  RETURN (SELECT p.ingress FROM partner.project_policy p WHERE p.project_id=project);
END;
$$;
--> statement-breakpoint
-- The approval attests the entire map, not just the buyers with payments so
-- far. Adding another subject or alias after approval changes that map.
CREATE FUNCTION partner.guard_map() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF partner.current_ingress(NEW.project_id)='mixed' THEN
    RAISE EXCEPTION 'Cannot extend the approved purchase map' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_domain BEFORE INSERT ON partner.purchase_domain FOR EACH ROW EXECUTE FUNCTION partner.guard_map();
--> statement-breakpoint
CREATE TRIGGER guard_scope BEFORE INSERT ON partner.purchase_scope FOR EACH ROW EXECUTE FUNCTION partner.guard_map();
--> statement-breakpoint
-- Guard native financial intake before it can create pending work, including
-- a paid-history assertion for a buyer reserved to the other engine.
CREATE FUNCTION partner.guard_native() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE policy text;
BEGIN
  policy := partner.current_ingress(NEW.project_id);
  IF policy='partner' OR (policy='mixed' AND NOT partner.scope_matches(NEW.project_id,NEW.participant_id,'native')) THEN
    RAISE EXCEPTION 'Native purchase scope not admitted' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER partner_guard_event BEFORE INSERT ON public.event FOR EACH ROW WHEN (NEW.type='purchase') EXECUTE FUNCTION partner.guard_native();
--> statement-breakpoint
CREATE TRIGGER partner_guard_history BEFORE INSERT ON public.paid_history_evidence FOR EACH ROW EXECUTE FUNCTION partner.guard_native();
--> statement-breakpoint
CREATE FUNCTION partner.guard_payment() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  fact partner.event%ROWTYPE;
  snapshot jsonb;
  price jsonb;
BEGIN
  SELECT e.* INTO fact FROM partner.event e JOIN partner.event_definition d ON d.id=e.definition_id
    WHERE e.project_id=NEW.project_id AND e.id=NEW.event_id AND d.type='purchase';
  IF NOT FOUND OR (NEW.program_id,NEW.buyer_id,NEW.mode,NEW.external_resource_id) IS DISTINCT FROM
    (fact.program_id,fact.participant_id,fact.mode,fact.business_key) THEN
    RAISE EXCEPTION 'Mismatched purchase event' USING ERRCODE='23503';
  END IF;
  IF NOT EXISTS (SELECT FROM public.source_namespace s WHERE s.project_id=NEW.project_id
      AND s.id=NEW.source_namespace_id AND s.provider='api' AND s.account_key='default') THEN
    RAISE EXCEPTION 'Expected the project API namespace' USING ERRCODE='23503';
  END IF;
  IF NEW.buyer_id IS NOT NULL AND NOT EXISTS (SELECT FROM public.participant b JOIN partner.project_policy p
    ON p.project_id=b.project_id AND p.customer_kind=b.kind WHERE b.project_id=NEW.project_id AND b.id=NEW.buyer_id
    AND (b.kind<>'group' OR EXISTS (SELECT FROM partner.identity i WHERE i.project_id=b.project_id
      AND i.participant_id=b.id AND i.origin='tenant' AND i.external_id=b.external_id))) THEN
    RAISE EXCEPTION 'Unverified purchase identity' USING ERRCODE='23503';
  END IF;
  IF NEW.mode='offer' AND NOT EXISTS (
      SELECT FROM partner.reservation r WHERE r.project_id=NEW.project_id AND r.id=fact.metadata->>'reservationId'
        AND r.phase='bound' AND r.source_namespace_id=NEW.source_namespace_id AND r.invoice_id=NEW.external_resource_id
        AND r.offer->'firstPaidOnly'=to_jsonb(NEW.first_paid_only) AND NEW.currency='RUB'
        AND r.binding->>'agreedMinor'=NEW.paid_minor::text AND fact.metadata->>'paidMinor'=NEW.paid_minor::text) THEN
    RAISE EXCEPTION 'Invoice differs from accepted terms' USING ERRCODE='23514';
  END IF;
  IF NEW.mode='frozen' THEN
    snapshot := fact.metadata->'referralSnapshot';
    price := snapshot->'pricing';
    IF (snapshot->'firstPaidOnly'=to_jsonb(NEW.first_paid_only)
        AND jsonb_typeof(snapshot#>'{commission,rules}')='array'
        AND fact.metadata->'orderAmountMinor'=to_jsonb(NEW.paid_minor)
        AND price->'payableAmountMinor'=to_jsonb(NEW.paid_minor)
        AND price->>'currency'=NEW.currency AND fact.metadata->>'currency'=NEW.currency
        AND jsonb_typeof(price->'baseAmountMinor')='number'
        AND jsonb_typeof(price->'discountAmountMinor')='number') IS NOT TRUE THEN
      RAISE EXCEPTION 'Purchase differs from accepted terms' USING ERRCODE='23514';
    END IF;
    IF (price->>'discountAmountMinor')::numeric<0 OR
       (price->>'baseAmountMinor')::numeric-(price->>'discountAmountMinor')::numeric<>NEW.paid_minor THEN
      RAISE EXCEPTION 'Unbalanced checkout snapshot' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_payment BEFORE INSERT ON partner.purchase FOR EACH ROW EXECUTE FUNCTION partner.guard_payment();
--> statement-breakpoint
-- Both directions are checked. Deferred validation permits event -> payment
-- -> claim in one transaction without mutating any of them after insertion.
CREATE FUNCTION partner.require_payment() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.business_key IS NOT NULL AND EXISTS (SELECT FROM partner.event_definition d WHERE d.id=NEW.definition_id AND d.type='purchase')
     AND NOT EXISTS (SELECT FROM partner.purchase p WHERE p.project_id=NEW.project_id AND p.event_id=NEW.id) THEN
    RAISE EXCEPTION 'Purchase event without financial root' USING ERRCODE='23514';
  END IF;
  IF NEW.mode='offer' AND (NOT EXISTS (
    SELECT FROM partner.purchase b JOIN partner.application a ON a.project_id=b.project_id AND a.purchase_id=b.id
      WHERE b.project_id=NEW.project_id AND b.event_id=NEW.id AND a.reservation_id=NEW.metadata->>'reservationId') OR
      jsonb_array_length(NEW.rule_snapshot->'rules')<>(SELECT count(*) FROM partner.commission c
        WHERE c.project_id=NEW.project_id AND c.event_id=NEW.id)) THEN
    RAISE EXCEPTION 'Incomplete paid application' USING ERRCODE='23514';
  END IF;
  IF NEW.mode='frozen' AND NEW.outcome='processed' AND
    jsonb_array_length(NEW.metadata#>'{referralSnapshot,commission,rules}')<>(
      SELECT count(*) FROM partner.commission c WHERE c.project_id=NEW.project_id AND c.event_id=NEW.id) THEN
    RAISE EXCEPTION 'Incomplete frozen commission set' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER require_payment AFTER INSERT ON partner.event DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION partner.require_payment();
--> statement-breakpoint
CREATE FUNCTION partner.require_claim() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM partner.first_claim c WHERE c.project_id=NEW.project_id AND c.buyer_id=NEW.buyer_id AND c.event_id=NEW.event_id) THEN
    RAISE EXCEPTION 'Missing first-payment claim' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER require_claim AFTER INSERT ON partner.purchase DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.first_paid_only) EXECUTE FUNCTION partner.require_claim();
--> statement-breakpoint
CREATE FUNCTION partner.reserve_purchase() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  policy text;
  buyer text;
  source_engine text;
BEGIN
  policy := partner.current_ingress(NEW.project_id);
  IF TG_TABLE_SCHEMA='public' THEN
    IF policy IS NULL THEN RETURN NULL; END IF;
    IF policy='partner' THEN RAISE EXCEPTION 'Native purchase disabled' USING ERRCODE='23514'; END IF;
    source_engine := 'native';
    buyer := NEW.participant_id;
  ELSE
    source_engine := 'partner';
    buyer := NEW.buyer_id;
  END IF;
  IF policy='mixed' AND NOT partner.scope_matches(NEW.project_id,buyer,source_engine) THEN
    RAISE EXCEPTION 'Purchase outside admitted domain' USING ERRCODE='23514';
  END IF;
  INSERT INTO partner.resource_owner AS o (project_id,source_namespace_id,resource_type,external_resource_id,engine,purchase_id)
    VALUES (NEW.project_id,NEW.source_namespace_id,NEW.resource_type,NEW.external_resource_id,source_engine,NEW.id)
    ON CONFLICT (project_id,source_namespace_id,resource_type,external_resource_id)
    DO UPDATE SET purchase_id=EXCLUDED.purchase_id, pending_adjustment_id=NULL, reservation_id=NULL
    WHERE (o.engine='native' AND EXCLUDED.engine='native' AND o.pending_adjustment_id IS NOT NULL)
       OR (o.engine='partner' AND EXCLUDED.engine='partner' AND o.reservation_id IS NOT NULL);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Financial resource already owned' USING ERRCODE='23505', CONSTRAINT='resource_owner_pk';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER partner_reserve_purchase AFTER INSERT ON public.purchase FOR EACH ROW EXECUTE FUNCTION partner.reserve_purchase();
--> statement-breakpoint
CREATE TRIGGER reserve_purchase AFTER INSERT ON partner.purchase FOR EACH ROW EXECUTE FUNCTION partner.reserve_purchase();
--> statement-breakpoint
CREATE FUNCTION partner.reserve_adjustment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE policy text;
BEGIN
  policy := partner.current_ingress(NEW.project_id);
  IF policy IS NULL THEN RETURN NULL; END IF;
  IF policy='partner' THEN RAISE EXCEPTION 'Native adjustment disabled' USING ERRCODE='23514'; END IF;
  IF TG_OP='INSERT' AND NEW.purchase_id IS NULL THEN
    INSERT INTO partner.resource_owner (project_id,source_namespace_id,resource_type,external_resource_id,engine,pending_adjustment_id)
      VALUES (NEW.project_id,NEW.source_namespace_id,NEW.resource_type,NEW.external_resource_id,'native',NEW.id)
      ON CONFLICT (project_id,source_namespace_id,resource_type,external_resource_id) DO NOTHING;
  END IF;
  IF NOT EXISTS (SELECT FROM partner.resource_owner o WHERE o.project_id=NEW.project_id AND o.source_namespace_id=NEW.source_namespace_id
    AND o.resource_type=NEW.resource_type AND o.external_resource_id=NEW.external_resource_id AND o.engine='native'
    AND (NEW.purchase_id IS NULL OR o.purchase_id=NEW.purchase_id)
    AND NOT EXISTS (SELECT FROM partner.resource_alias a WHERE
      (a.project_id,a.source_namespace_id,a.resource_type,a.external_resource_id)=
      (o.project_id,o.source_namespace_id,o.resource_type,o.external_resource_id))) THEN
    RAISE EXCEPTION 'Adjustment targets a different engine' USING ERRCODE='23505', CONSTRAINT='resource_owner_pk';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER partner_reserve_adjustment AFTER INSERT OR UPDATE OF purchase_id ON public.purchase_adjustment FOR EACH ROW EXECUTE FUNCTION partner.reserve_adjustment();
--> statement-breakpoint
CREATE FUNCTION partner.reserve_alias() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO partner.resource_owner (project_id,source_namespace_id,resource_type,external_resource_id,engine,purchase_id)
    SELECT o.project_id,o.source_namespace_id,NEW.resource_type,NEW.external_resource_id,o.engine,o.purchase_id
    FROM partner.resource_owner o WHERE o.project_id=NEW.project_id AND o.source_namespace_id=NEW.source_namespace_id
      AND o.resource_type=NEW.root_type AND o.external_resource_id=NEW.root_id AND o.purchase_id IS NOT NULL
      AND NOT EXISTS (SELECT FROM partner.resource_alias a WHERE a.project_id=o.project_id AND a.source_namespace_id=o.source_namespace_id
        AND a.resource_type=o.resource_type AND a.external_resource_id=o.external_resource_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'Alias must target a purchase root' USING ERRCODE='23503'; END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reserve_alias AFTER INSERT ON partner.resource_alias FOR EACH ROW EXECUTE FUNCTION partner.reserve_alias();
--> statement-breakpoint
-- An unpaid but independently confirmed order also has one engine. Do not
-- let a direct major payment or an early native adjustment claim it first.
CREATE FUNCTION partner.guard_proven_order() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  proof partner.order_evidence%ROWTYPE;
BEGIN
  IF NEW.resource_type<>'order' THEN RETURN NEW; END IF;
  SELECT a.* INTO proof FROM partner.order_evidence a JOIN public.source_namespace s
    ON s.project_id=a.project_id AND s.id=NEW.source_namespace_id AND s.provider='api' AND s.account_key='default'
    WHERE a.project_id=NEW.project_id AND a.order_id=NEW.external_resource_id;
  IF FOUND AND (NEW.engine<>'partner' OR NOT EXISTS (
    SELECT FROM partner.purchase b JOIN partner.event e ON e.project_id=b.project_id AND e.id=b.event_id
    JOIN partner.referral r ON r.project_id=e.project_id AND r.id=e.referral_id
    WHERE b.project_id=NEW.project_id AND b.id=NEW.purchase_id AND b.mode='frozen'
      AND b.program_id=proof.program_id AND r.external_id=proof.external_id
      AND e.metadata->'referralSnapshot'=proof.snapshot
  )) THEN
    RAISE EXCEPTION 'Verified checkout already owns order' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_proven_order BEFORE INSERT ON partner.resource_owner FOR EACH ROW EXECUTE FUNCTION partner.guard_proven_order();
--> statement-breakpoint
CREATE FUNCTION partner.protect_resource() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.reservation_id IS NOT NULL AND NEW.reservation_id IS NULL AND NEW.engine='partner'
    AND (NEW.project_id,NEW.source_namespace_id,NEW.resource_type,NEW.external_resource_id)=
        (OLD.project_id,OLD.source_namespace_id,OLD.resource_type,OLD.external_resource_id) AND (
      EXISTS (SELECT FROM partner.purchase b JOIN partner.event e ON e.project_id=b.project_id AND e.id=b.event_id
        WHERE b.project_id=NEW.project_id AND b.id=NEW.purchase_id AND b.mode='offer'
          AND e.metadata->>'reservationId'=OLD.reservation_id AND b.external_resource_id=NEW.external_resource_id)
      OR EXISTS (SELECT FROM partner.application a WHERE a.project_id=NEW.project_id AND a.id=NEW.application_id
        AND a.kind='zero' AND a.reservation_id=OLD.reservation_id AND a.invoice_id=NEW.external_resource_id)) THEN
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' OR OLD.pending_adjustment_id IS NULL OR NEW.pending_adjustment_id IS NOT NULL
    OR NEW.engine<>'native' OR NOT EXISTS (SELECT FROM public.purchase p WHERE p.project_id=OLD.project_id
      AND p.id=NEW.purchase_id AND p.source_namespace_id=OLD.source_namespace_id AND p.resource_type=OLD.resource_type
      AND p.external_resource_id=OLD.external_resource_id)
    OR (NEW.project_id,NEW.source_namespace_id,NEW.resource_type,NEW.external_resource_id) IS DISTINCT FROM
       (OLD.project_id,OLD.source_namespace_id,OLD.resource_type,OLD.external_resource_id) THEN
    RAISE EXCEPTION 'Cannot reassign financial ownership' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER protect_resource BEFORE UPDATE OR DELETE ON partner.resource_owner FOR EACH ROW EXECUTE FUNCTION partner.protect_resource();
--> statement-breakpoint
-- Compare the same multiset of (type, external ID) as native paid-history
-- reconciliation. A proof covers its own namespaces and inclusive window.
CREATE FUNCTION partner.manifest_matches(h public.paid_history_evidence) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN NOT h.complete OR jsonb_typeof(h.purchase_keys)<>'array' THEN false
    ELSE EXISTS (SELECT FROM public.paid_history_namespace n
        WHERE n.project_id=h.project_id AND n.evidence_id=h.id)
      AND ARRAY(SELECT jsonb_build_array(k->>'resourceType',k->>'externalResourceId')
        FROM jsonb_array_elements(h.purchase_keys) k ORDER BY 1)
      = ARRAY(SELECT jsonb_build_array(p.resource_type,p.external_resource_id)
        FROM public.purchase p JOIN public.paid_history_namespace n
          ON n.project_id=p.project_id AND n.source_namespace_id=p.source_namespace_id
        WHERE n.evidence_id=h.id AND p.project_id=h.project_id AND p.participant_id=h.participant_id
          AND p.paid_at BETWEEN h.covered_from AND h.covered_through ORDER BY 1)
    END;
$$;
--> statement-breakpoint
-- Trusted activation is infrequent. Fence writers before taking inventory;
-- under READ COMMITTED the queries after the lock see the writers that won.
CREATE FUNCTION partner.activate_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM unnest(NEW.custom_definition_ids) AS allowed(id) WHERE NOT EXISTS (
    SELECT FROM partner.event_definition d WHERE d.id=allowed.id AND d.type NOT IN ('signup','purchase'))) THEN
    RAISE EXCEPTION 'Unknown custom definition' USING ERRCODE='23503';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF (NEW.project_id,NEW.customer_kind) IS DISTINCT FROM (OLD.project_id,OLD.customer_kind)
       OR (OLD.ingress='mixed' AND (NEW.ingress,NEW.mixed_evidence) IS DISTINCT FROM (OLD.ingress,OLD.mixed_evidence)) THEN
      RAISE EXCEPTION 'Cannot replace approved policy' USING ERRCODE='23514';
    END IF;
    IF NEW.ingress=OLD.ingress THEN RETURN NULL; END IF;
  END IF;
  IF current_setting('transaction_isolation')<>'read committed' AND NOT (
      current_setting('transaction_isolation')='serializable' AND current_database()='refref_target'
      AND session_user=current_user AND current_user='transfer_writer'
      AND EXISTS (SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND granted AND locktype='relation'
        AND relation='public.project'::regclass AND mode='ExclusiveLock')
      AND EXISTS (SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND granted AND locktype='advisory'
        AND classid=735539 AND objid=9 AND objsubid=2 AND mode='ExclusiveLock')) THEN
    RAISE EXCEPTION 'Policy activation requires a current inventory' USING ERRCODE='23514';
  END IF;
  LOCK TABLE public.event, public.purchase, public.purchase_adjustment, public.paid_history_evidence,
    public.paid_history_namespace, public.referral, partner.referral, partner.event, partner.purchase,
    partner.purchase_domain, partner.purchase_scope, partner.reservation, partner.adjustment IN SHARE MODE;
  -- Version fence for current_ingress; no Project fields or timestamps change.
  UPDATE public.project SET name=name WHERE id=NEW.project_id;
  IF EXISTS (SELECT FROM public.event e WHERE e.project_id=NEW.project_id AND e.type='purchase'
        AND (NEW.ingress='partner' OR e.processing_state<>'complete' OR NOT EXISTS (
          SELECT FROM public.purchase p WHERE p.project_id=e.project_id AND p.event_id=e.id)))
    OR EXISTS (SELECT FROM public.purchase_adjustment a WHERE a.project_id=NEW.project_id
        AND (NEW.ingress='partner' OR a.processing_state<>'complete' OR a.purchase_id IS NULL))
    OR EXISTS (SELECT FROM public.paid_history_evidence h WHERE h.project_id=NEW.project_id
        AND (NEW.ingress='partner' OR NOT partner.scope_matches(h.project_id,h.participant_id,'native')
          OR (NOT EXISTS (SELECT FROM public.paid_history_evidence next
                WHERE next.project_id=h.project_id AND next.supersedes_evidence_id=h.id)
              AND NOT partner.manifest_matches(h)))) THEN
    RAISE EXCEPTION 'Incompatible native history or work in progress' USING ERRCODE='23514';
  END IF;
  IF NEW.ingress='partner' THEN RETURN NULL; END IF;
  IF EXISTS (SELECT FROM partner.reservation r WHERE r.project_id=NEW.project_id AND r.phase IN ('reserved','bound'))
    OR EXISTS (SELECT FROM partner.adjustment a WHERE a.project_id=NEW.project_id AND a.state='pending') THEN
    RAISE EXCEPTION 'Partner work in progress' USING ERRCODE='23514';
  END IF;
  IF (SELECT count(DISTINCT d.engine) FROM partner.purchase_scope s JOIN partner.purchase_domain d
      ON (d.project_id,d.id)=(s.project_id,s.domain_id) WHERE s.project_id=NEW.project_id)<>2
    OR EXISTS (SELECT FROM public.purchase p WHERE p.project_id=NEW.project_id
        AND NOT partner.scope_matches(p.project_id,p.participant_id,'native'))
    OR EXISTS (SELECT FROM public.referral r WHERE r.project_id=NEW.project_id
        AND NOT partner.scope_matches(r.project_id,r.referee_participant_id,'native'))
    OR EXISTS (SELECT FROM partner.referral r WHERE r.project_id=NEW.project_id AND NOT EXISTS (
        SELECT FROM public.participant b WHERE b.project_id=r.project_id AND b.kind=NEW.customer_kind
          AND (b.external_id=r.external_id OR EXISTS (SELECT FROM public.participant_rekey k
            WHERE k.project_id=b.project_id AND k.participant_id=b.id AND k.previous_external_id=r.external_id))
          AND partner.scope_matches(r.project_id,b.id,'partner')))
    OR EXISTS (SELECT FROM partner.event e JOIN partner.event_definition d ON d.id=e.definition_id
        WHERE e.project_id=NEW.project_id AND d.type='purchase' AND (e.outcome<>'processed' OR NOT EXISTS (
          SELECT FROM partner.purchase p WHERE p.project_id=e.project_id AND p.event_id=e.id
            AND partner.scope_matches(p.project_id,p.buyer_id,'partner')))) THEN
    RAISE EXCEPTION 'Incomplete or overlapping purchase domains' USING ERRCODE='23514';
  END IF;
  INSERT INTO partner.resource_owner (project_id,source_namespace_id,resource_type,external_resource_id,engine,purchase_id)
    SELECT p.project_id,p.source_namespace_id,p.resource_type,p.external_resource_id,'native',p.id
    FROM public.purchase p WHERE p.project_id=NEW.project_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER activate_policy AFTER INSERT OR UPDATE ON partner.project_policy FOR EACH ROW EXECUTE FUNCTION partner.activate_policy();
--> statement-breakpoint
REVOKE ALL ON SCHEMA partner FROM PUBLIC;
--> statement-breakpoint
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA partner FROM PUBLIC;
--> statement-breakpoint
-- On the disposable runner there is no application role. Private migrations
-- must fail if provisioning did not create it. No schema CREATE, no TRUNCATE,
-- no policy/evidence/registry writes, no arbitrary audit or terminal updates.
DO $$
DECLARE
  app_role text := CASE current_user
    WHEN 'refref_migrator' THEN 'refref_app'
    WHEN 'refref_demo_migrator' THEN 'refref_demo'
    WHEN 'local_migrator' THEN 'local_app'
  END;
BEGIN
  IF app_role IS NOT NULL THEN
    EXECUTE format('GRANT USAGE ON SCHEMA partner TO %I', app_role);
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA partner TO %I', app_role);
    EXECUTE format('GRANT INSERT ON partner.event_definition, partner.owner, partner.identity, partner.terms, partner.program_review,
      partner.acceptance, partner.link, partner.referral, partner.event_status_history, partner.purchase,
      partner.first_claim, partner.commission TO %I', app_role);
    EXECUTE format('GRANT INSERT ON partner.application, partner.reservation TO %I', app_role);
    EXECUTE format('GRANT UPDATE (phase,invoice_id,binding,closure,updated_at) ON partner.reservation TO %I', app_role);
    EXECUTE format('GRANT INSERT, UPDATE (enabled) ON partner.console_admission TO %I', app_role);
    EXECUTE format('GRANT INSERT, UPDATE ON partner.program, partner.rule, partner.code TO %I', app_role);
    EXECUTE format('GRANT DELETE ON partner.program TO %I', app_role);
    -- SELECT FOR UPDATE requires an update privilege; the immutable triggers
    -- still reject all changes to the original owner or edition.
    EXECUTE format('GRANT UPDATE (verified_at) ON partner.owner TO %I', app_role);
    EXECUTE format('GRANT UPDATE (updated_at) ON partner.terms TO %I', app_role);
    EXECUTE format('GRANT INSERT, UPDATE (outcome,updated_at) ON partner.event TO %I', app_role);
  END IF;
END;
$$;
