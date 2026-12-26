-- Guard input after generation of the partner settlement tables. Both FKs are
-- needed: a nullable historical currency must not disable beneficiary checks.
CREATE UNIQUE INDEX commission_account ON partner.commission USING btree (project_id,id,participant_id);
--> statement-breakpoint
CREATE UNIQUE INDEX commission_money ON partner.commission USING btree (project_id,id,participant_id,currency);
--> statement-breakpoint
ALTER TABLE partner.commission_decision ADD CONSTRAINT decision_owner_fk FOREIGN KEY(project_id,commission_id,participant_id)
  REFERENCES partner.commission(project_id,id,participant_id) ON DELETE RESTRICT,
  ADD CONSTRAINT decision_money_fk FOREIGN KEY(project_id,commission_id,participant_id,currency)
  REFERENCES partner.commission(project_id,id,participant_id,currency) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE partner.commission_delta ADD CONSTRAINT delta_commission_fk FOREIGN KEY(project_id,commission_id,participant_id,currency)
  REFERENCES partner.commission(project_id,id,participant_id,currency) ON DELETE RESTRICT;
--> statement-breakpoint
-- Historical inserts are restricted to the migrator or the isolated P09
-- rehearsal transaction. No new role memberships, grants or SECURITY DEFINER
-- access to the operator journal. Ordinary installs have no transfer roles.
CREATE FUNCTION partner.guard_settlement_import() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user<>'transfer_writer' THEN
    IF current_user=pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid=TG_RELID)) THEN
      RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='commission' THEN
      IF NEW.event_id IS NOT NULL AND NEW.rule_id IS NOT NULL AND NEW.disbursed_at IS NULL
        AND NEW.amount_minor IS NOT NULL AND NEW.currency IN ('USD','GBP','EUR','RUB')
        AND (NEW.type,NEW.initial_status) IN (('cash','pending_disbursal'),('discount','approved')) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'Historical settlement requires migration' USING ERRCODE='23514';
  END IF;
  IF session_user<>current_user OR pg_catalog.current_database()<>'refref_target'
      OR pg_catalog.current_setting('transaction_isolation')<>'serializable'
      OR NOT EXISTS (SELECT FROM pg_catalog.pg_roles w JOIN pg_catalog.pg_roles app ON app.rolname='refref_app'
        WHERE w.rolname=current_user AND NOT (w.rolsuper OR w.rolcreaterole OR w.rolcreatedb OR w.rolreplication
          OR w.rolbypassrls OR pg_catalog.pg_has_role(w.oid,app.oid,'MEMBER')))
      OR NOT EXISTS (SELECT FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_database d ON d.oid=l.database
        WHERE l.pid=pg_catalog.pg_backend_pid() AND d.datname=pg_catalog.current_database()
          AND l.locktype='advisory' AND l.classid=735539 AND l.objid=9 AND l.objsubid=2
          AND l.mode='ExclusiveLock' AND l.granted)
      OR 3<>(SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='refref_guard' AND c.relname IN ('installation','transfer_receipt','transfer_completion')
          AND c.relkind='r' AND c.relpersistence='p' AND NOT (c.relrowsecurity OR c.relhassubclass OR c.relispartition)
          AND pg_catalog.pg_get_userbyid(c.relowner) NOT IN ('transfer_writer','transfer_reader')) THEN
    RAISE EXCEPTION 'Restricted transfer target required' USING ERRCODE='23514';
  END IF;
  -- Resolve operator-only relations only after checking this is the target.
  -- Both receipts must belong to this transaction, not a prior rehearsal.
  IF (SELECT count(*)=1 AND count(i.marker)=1 FROM ONLY refref_guard.installation i) IS NOT TRUE
      OR EXISTS (SELECT FROM ONLY refref_guard.transfer_completion)
      OR NOT EXISTS (
        SELECT FROM ONLY refref_guard.transfer_receipt p JOIN ONLY refref_guard.transfer_receipt r ON r.snapshot=p.snapshot
        WHERE p.source_table='public.product' AND p.source_id=NEW.project_id AND p.disposition='imported'
          AND r.source_table='public.participant' AND r.source_id=NEW.participant_id AND r.disposition='imported'
          AND p.detail->>'projectId'=NEW.project_id AND r.detail->>'projectId'=NEW.project_id
          AND p.xmin=pg_catalog.pg_current_xact_id()::xid AND r.xmin=p.xmin) THEN
    RAISE EXCEPTION 'Unproven transfer account' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_original_settlement BEFORE INSERT ON partner.commission FOR EACH ROW EXECUTE FUNCTION partner.guard_settlement_import();
--> statement-breakpoint
CREATE TRIGGER guard_import_payout BEFORE INSERT ON partner.payout FOR EACH ROW WHEN (NEW.import_evidence IS NOT NULL)
  EXECUTE FUNCTION partner.guard_settlement_import();
--> statement-breakpoint
CREATE TRIGGER guard_import_action BEFORE INSERT ON partner.payout_action FOR EACH ROW EXECUTE FUNCTION partner.guard_settlement_import();
--> statement-breakpoint
CREATE VIEW partner.commission_net AS
SELECT c.id,c.project_id,c.program_id,c.participant_id,c.event_id,c.rule_id,c.type,c.currency,c.created_at,
  c.amount_minor AS original_minor, d.amount::bigint AS adjusted_minor, (c.amount_minor+d.amount)::bigint AS net_minor,
  coalesce(h.status,c.initial_status) AS status,
  coalesce(c.disbursed_at,CASE WHEN h.status='disbursed' THEN h.created_at END) AS disbursed_at,
  c.type='cash' AND (e.mode IS DISTINCT FROM 'classic' OR e.outcome IS DISTINCT FROM 'processed'
    OR g.mode<>'classic' OR g.server_tracking OR c.amount_minor IS NULL OR c.currency IS NULL
    OR c.currency NOT IN ('USD','GBP','EUR','RUB') OR coalesce(g.config->'serverTracking','false')<>'false'::jsonb
    OR coalesce(g.config#>'{rewardConfig,firstPaidOnly}','false')<>'false'::jsonb
    OR coalesce(g.approved_economics->'firstPaidOnly','false')<>'false'::jsonb
    OR EXISTS (SELECT FROM partner.owner o WHERE o.project_id=c.project_id AND o.participant_id=c.participant_id)
    OR EXISTS (SELECT FROM partner.purchase b WHERE b.project_id=c.project_id AND b.event_id=c.event_id AND b.first_paid_only)
    OR EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.rule_snapshot->'rules')='array'
        THEN e.rule_snapshot->'rules' ELSE '[]' END) r WHERE r->>'ruleId'=c.rule_id
        AND r#>'{config,conditions,firstPaidOnly}'='true'::jsonb)) AS payout_managed
FROM partner.commission c JOIN partner.program g ON g.project_id=c.project_id AND g.id=c.program_id
LEFT JOIN partner.event e ON e.project_id=c.project_id AND e.id=c.event_id
LEFT JOIN LATERAL (SELECT status,created_at FROM partner.commission_decision h
  WHERE h.project_id=c.project_id AND h.commission_id=c.id ORDER BY sequence DESC LIMIT 1) h ON true
CROSS JOIN LATERAL (SELECT coalesce(sum(delta_minor),0) AS amount FROM partner.commission_delta d
  WHERE d.project_id=c.project_id AND d.commission_id=c.id) d;
--> statement-breakpoint
CREATE FUNCTION partner.lock_wallet(project text, participant text, unit text) RETURNS void
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(jsonb_build_array('partner.wallet',project,participant,unit)::text,0));
$$;
--> statement-breakpoint
-- One snapshot; never join a withdrawal to individual codes/rules. Grouping by
-- program describes accruals, not an allocation of earlier bank transfers.
CREATE FUNCTION partner.wallet_state(project text, participant text, unit text)
RETURNS TABLE(eligible_minor numeric,reserved_minor numeric,completed_minor numeric,available_minor numeric,
  review_hold boolean,setoff_hold boolean,programs jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH cash AS MATERIALIZED (
    SELECT id,program_id,event_id,net_minor,adjusted_minor FROM partner.commission_net
    WHERE project_id=project AND participant_id=participant AND currency=unit
      AND type='cash' AND status='approved' AND disbursed_at IS NULL
  ), earnings AS (
    SELECT program_id,coalesce(sum(net_minor),0) AS earned,sum(adjusted_minor) AS movement FROM cash GROUP BY program_id
  ), totals AS (
    SELECT coalesce(sum(earned),0) AS earned,coalesce(jsonb_agg(jsonb_build_object('programId',program_id,
      'eligibleMinor',earned::text,'adjustedMinor',movement::text) ORDER BY program_id),'[]') AS breakdown FROM earnings
  ), outgoing AS MATERIALIZED (
    SELECT status,created_at,amount_minor FROM partner.payout WHERE project_id=project AND participant_id=participant
      AND currency=unit AND status IN ('requested','processing','completed')
  ), paid AS (
    SELECT coalesce(sum(amount_minor) FILTER (WHERE status IN ('requested','processing')),0) AS reserved,
      coalesce(sum(amount_minor) FILTER (WHERE status='completed'),0) AS completed FROM outgoing
  )
  SELECT earned,reserved,completed,earned-reserved-completed,
    EXISTS (SELECT FROM cash c JOIN partner.purchase b ON b.project_id=project AND b.event_id=c.event_id
      JOIN partner.adjustment a ON (a.project_id,a.source_namespace_id,a.resource_type,a.order_id)=
        (b.project_id,b.source_namespace_id,b.resource_type,b.external_resource_id) WHERE a.program_id=b.program_id AND a.state='review'),
    -- An outstanding earlier payout and an unreversed reduction can make
    -- another contract's earnings conceal debt. Do not infer consent from net.
    EXISTS (SELECT FROM cash c JOIN partner.commission_delta d ON d.project_id=project AND d.commission_id=c.id
      JOIN partner.adjustment a ON a.project_id=d.project_id AND a.id=d.adjustment_id
      JOIN partner.adjustment_admission m ON m.project_id=a.project_id AND m.program_id=a.program_id AND m.version=a.version
      WHERE c.adjusted_minor<0 AND d.delta_minor<0 AND NOT m.allow_setoff
        AND EXISTS (SELECT FROM outgoing x WHERE x.created_at<=a.applied_at)
        AND EXISTS (SELECT FROM earnings e WHERE e.program_id<>c.program_id AND e.earned>0)),breakdown
  FROM totals CROSS JOIN paid;
$$;
--> statement-breakpoint
-- Recheck role and account state for direct SQL too. Historical INSERT with
-- import evidence is separate: an old operator may have left the workspace.
CREATE FUNCTION partner.require_settlement_actor(project text, actor text, merchant boolean) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF merchant AND NOT EXISTS (SELECT FROM public.workspace_member m JOIN public.project g ON g.workspace_id=m.workspace_id
      WHERE g.id=project AND m.user_id=actor AND m.role IN ('owner','admin') FOR SHARE OF m) THEN
    RAISE EXCEPTION 'Settlement requires a current administrator' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (SELECT FROM public."user" u LEFT JOIN partner.account_state a ON a.user_id=u.id
      WHERE u.id=actor AND u.email_verified AND a.banned IS NOT TRUE AND a.service IS NOT TRUE) THEN
    RAISE EXCEPTION 'Settlement requires a verified person' USING ERRCODE='23514';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION partner.guard_decision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  original partner.commission%ROWTYPE;
  current_row partner.commission_net%ROWTYPE;
  balance record;
  change numeric;
BEGIN
  PERFORM partner.require_settlement_actor(NEW.project_id,NEW.actor_id,true);
  -- Lock owner admission and program configuration before the wallet. A
  -- newly inserted owner also needs a key-share lock on this participant.
  SELECT * INTO original FROM partner.commission WHERE project_id=NEW.project_id AND id=NEW.commission_id;
  IF NOT FOUND OR (NEW.participant_id,NEW.currency) IS DISTINCT FROM (original.participant_id,original.currency) THEN
    RAISE EXCEPTION 'Different commission account' USING ERRCODE='23514';
  END IF;
  PERFORM FROM public.participant WHERE project_id=NEW.project_id AND id=NEW.participant_id FOR UPDATE;
  PERFORM FROM partner.program WHERE project_id=NEW.project_id AND id=original.program_id FOR SHARE;
  PERFORM partner.lock_wallet(NEW.project_id,NEW.participant_id,NEW.currency);
  PERFORM FROM partner.commission WHERE project_id=NEW.project_id AND id=NEW.commission_id FOR UPDATE;
  SELECT * INTO STRICT current_row FROM partner.commission_net WHERE project_id=NEW.project_id AND id=NEW.commission_id;
  IF current_row.disbursed_at IS NOT NULL OR current_row.status='disbursed' OR current_row.status=NEW.status THEN
    RAISE EXCEPTION 'Commission already decided' USING ERRCODE='23514';
  END IF;
  IF NEW.status='disbursed' AND (current_row.status<>'approved' OR current_row.payout_managed OR current_row.type NOT IN ('cash','discount')
    OR NOT EXISTS (SELECT FROM partner.event WHERE project_id=NEW.project_id AND id=original.event_id
      AND mode='classic' AND outcome='processed')) THEN
    RAISE EXCEPTION 'Not a directly deliverable commission' USING ERRCODE='23514';
  END IF;
  IF current_row.type='cash' THEN
    change := current_row.net_minor::numeric * ((NEW.status='approved')::int-(current_row.status='approved')::int);
    IF change<0 THEN
      SELECT * INTO balance FROM partner.wallet_state(NEW.project_id,NEW.participant_id,NEW.currency);
      IF balance.reserved_minor+balance.completed_minor>0 AND balance.available_minor+change<0 THEN
        RAISE EXCEPTION 'Decision would remove payout coverage' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  SELECT coalesce(max(sequence),0)+1 INTO NEW.sequence FROM partner.commission_decision
    WHERE project_id=NEW.project_id AND commission_id=NEW.commission_id;
  NEW.created_at := date_trunc('milliseconds',clock_timestamp());
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_decision BEFORE INSERT ON partner.commission_decision FOR EACH ROW EXECUTE FUNCTION partner.guard_decision();
--> statement-breakpoint
CREATE TRIGGER immutable_decision BEFORE UPDATE OR DELETE ON partner.commission_decision FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE FUNCTION partner.guard_payout() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  balance record;
  stamp timestamptz := clock_timestamp();
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Payout history required' USING ERRCODE='23514'; END IF;
  IF TG_OP='INSERT' THEN
    IF (jsonb_typeof(NEW.recipient->'name')='string' AND jsonb_typeof(NEW.recipient->'details')='string'
      AND jsonb_typeof(NEW.recipient->'providedAt')='string' AND jsonb_typeof(NEW.recipient->'providedBy')='string'
      AND NEW.recipient->>'providedBy'=NEW.requested_by AND isfinite((NEW.recipient->>'providedAt')::timestamptz)
      AND (NEW.recipient->>'providedAt')::timestamptz<=stamp
      AND length(NEW.recipient->>'name') BETWEEN 1 AND 200 AND (NEW.recipient->>'name') ~ '[^[:space:]]'
      AND length(NEW.recipient->>'details') BETWEEN 1 AND 1000 AND (NEW.recipient->>'details') ~ '[^[:space:]]'
      AND NEW.recipient-ARRAY['name','details','providedBy','providedAt']='{}'::jsonb) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid payout recipient' USING ERRCODE='23514';
    END IF;
    IF NEW.import_evidence IS NOT NULL THEN
      IF NEW.updated_at>clock_timestamp() THEN
        RAISE EXCEPTION 'Migration proof required' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status<>'requested' OR NOT EXISTS (SELECT FROM partner.owner o WHERE o.project_id=NEW.project_id
        AND o.user_id=NEW.requested_by AND o.participant_id=NEW.participant_id AND (o.verified_by=o.user_id OR o.evidence ~ '[^[:space:]]')) THEN
      RAISE EXCEPTION 'Verified request required' USING ERRCODE='23514';
    END IF;
    PERFORM partner.require_settlement_actor(NEW.project_id,NEW.requested_by,false);
    NEW.created_at := date_trunc('milliseconds',stamp);
  ELSE
    IF OLD.status IN ('completed','rejected') OR NEW.status NOT IN ('processing','completed','rejected')
      OR (OLD.status='requested' AND NEW.status='completed') OR (OLD.status='processing' AND NEW.status='processing')
      OR (NEW.project_id,NEW.id,NEW.participant_id,NEW.currency,NEW.amount_minor,NEW.requested_by,NEW.idempotency_key,
          NEW.recipient,NEW.created_at,NEW.import_evidence) IS DISTINCT FROM
         (OLD.project_id,OLD.id,OLD.participant_id,OLD.currency,OLD.amount_minor,OLD.requested_by,OLD.idempotency_key,
          OLD.recipient,OLD.created_at,OLD.import_evidence)
      OR (NEW.status<>'processing' AND (NEW.assigned_to,NEW.execution_method,NEW.provider,NEW.execution_namespace) IS DISTINCT FROM
          (OLD.assigned_to,OLD.execution_method,OLD.provider,OLD.execution_namespace)) THEN
      RAISE EXCEPTION 'Invalid payout transition' USING ERRCODE='23514';
    END IF;
    PERFORM partner.require_settlement_actor(NEW.project_id,
      CASE NEW.status WHEN 'processing' THEN NEW.assigned_to WHEN 'completed' THEN NEW.confirmed_by ELSE NEW.rejected_by END,true);
  END IF;
  NEW.updated_at := stamp;
  PERFORM partner.lock_wallet(NEW.project_id,NEW.participant_id,NEW.currency);
  IF NEW.status IN ('requested','processing') THEN
    SELECT * INTO balance FROM partner.wallet_state(NEW.project_id,NEW.participant_id,NEW.currency);
    IF balance.review_hold OR balance.setoff_hold OR balance.available_minor<(CASE WHEN NEW.status='requested' THEN NEW.amount_minor ELSE 0 END) THEN
      RAISE EXCEPTION 'Uncovered or disputed payout' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_payout BEFORE INSERT OR UPDATE OR DELETE ON partner.payout FOR EACH ROW EXECUTE FUNCTION partner.guard_payout();
--> statement-breakpoint
-- Runtime writes only the current payout row. Generate each attempt from the
-- accepted transition so evidence cannot be substituted or silently omitted.
CREATE FUNCTION partner.record_payout() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' AND NEW.import_evidence IS NOT NULL THEN RETURN NULL; END IF;
  IF NEW.status='requested' THEN
    INSERT INTO partner.payout_recipient(project_id,participant_id,recipient) VALUES(NEW.project_id,NEW.participant_id,NEW.recipient)
      ON CONFLICT(project_id,participant_id) DO UPDATE SET recipient=EXCLUDED.recipient;
  END IF;
  INSERT INTO partner.payout_action(project_id,participant_id,payout_id,currency,sequence,status,actor_id,created_at,evidence)
    VALUES(NEW.project_id,NEW.participant_id,NEW.id,NEW.currency,
      CASE WHEN NEW.status='requested' THEN 1 WHEN NEW.status='processing' OR NEW.assigned_to IS NULL THEN 2 ELSE 3 END,
      NEW.status,coalesce(NEW.confirmed_by,NEW.rejected_by,NEW.assigned_to,NEW.requested_by),NEW.updated_at,
      jsonb_strip_nulls(to_jsonb(NEW)-ARRAY['id','project_id','participant_id','currency','status','created_at','updated_at','recipient','import_evidence']));
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER record_payout AFTER INSERT OR UPDATE ON partner.payout FOR EACH ROW EXECUTE FUNCTION partner.record_payout();
--> statement-breakpoint
CREATE TRIGGER immutable_action BEFORE UPDATE OR DELETE ON partner.payout_action FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE FUNCTION partner.guard_action() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE b partner.payout%ROWTYPE;
BEGIN
  SELECT * INTO STRICT b FROM partner.payout WHERE project_id=NEW.project_id AND id=NEW.payout_id;
  IF (pg_trigger_depth()=1 AND b.import_evidence IS NULL) OR
      NEW.actor_id IS DISTINCT FROM (CASE NEW.status WHEN 'requested' THEN b.requested_by WHEN 'processing' THEN b.assigned_to
        WHEN 'completed' THEN b.confirmed_by WHEN 'rejected' THEN b.rejected_by END) OR
      -- F used the transaction start for updated_at but app time for
      -- requested.at. Only an imported action can outlive that old stamp.
      NEW.created_at<b.created_at OR NEW.created_at>clock_timestamp() OR
      (NEW.created_at>b.updated_at AND (b.import_evidence IS NULL OR pg_trigger_depth()<>1)) OR
      (NEW.sequence>1 AND NOT EXISTS (SELECT FROM partner.payout_action a WHERE a.project_id=NEW.project_id
        AND a.payout_id=NEW.payout_id AND a.sequence=NEW.sequence-1 AND a.created_at<=NEW.created_at
        AND a.status=CASE NEW.sequence WHEN 2 THEN 'requested' ELSE 'processing' END)) OR
      (NEW.status='rejected' AND (b.assigned_to IS NULL)<>(NEW.sequence=2)) THEN
    RAISE EXCEPTION 'Invalid payout history' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_action BEFORE INSERT ON partner.payout_action FOR EACH ROW EXECUTE FUNCTION partner.guard_action();
--> statement-breakpoint
CREATE FUNCTION partner.require_import_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM partner.payout_action WHERE project_id=NEW.project_id AND payout_id=NEW.id AND status=NEW.status) THEN
    RAISE EXCEPTION 'Missing historical payout audit' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER require_import_audit AFTER INSERT ON partner.payout DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.import_evidence IS NOT NULL) EXECUTE FUNCTION partner.require_import_audit();
--> statement-breakpoint
CREATE FUNCTION partner.guard_adjustment_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
    RAISE EXCEPTION 'Operator agreement required' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER adjustment_agreement BEFORE INSERT ON partner.adjustment_admission FOR EACH ROW EXECUTE FUNCTION partner.guard_adjustment_admission();
--> statement-breakpoint
CREATE TRIGGER immutable_agreement BEFORE UPDATE OR DELETE ON partner.adjustment_admission FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
-- A pending partner fact can predate the purchase. Fence the other engine on
-- both paths without inventing a purchase or pre-empting an invoice binding.
CREATE FUNCTION partner.guard_adjustment_engine() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('partner.adjustment',NEW.project_id,
    NEW.source_namespace_id,NEW.resource_type,NEW.external_resource_id)::text,0));
  IF EXISTS (SELECT FROM partner.adjustment a WHERE (a.project_id,a.source_namespace_id,a.resource_type,a.order_id)=
    (NEW.project_id,NEW.source_namespace_id,NEW.resource_type,NEW.external_resource_id)) THEN
    RAISE EXCEPTION 'Adjustment belongs to partner engine' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER adjustment_engine BEFORE INSERT ON partner.resource_owner FOR EACH ROW WHEN (NEW.engine='native')
  EXECUTE FUNCTION partner.guard_adjustment_engine();
--> statement-breakpoint
CREATE FUNCTION partner.guard_adjustment() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  previous bigint;
  last_sequence integer;
  debit bigint;
  wallet record;
BEGIN
  IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND (OLD.state<>'pending' OR NEW.state='pending' OR
    OLD.receipt_sequence IS DISTINCT FROM NEW.receipt_sequence OR
    (NEW.id,NEW.project_id,NEW.source_namespace_id,NEW.program_id,NEW.resource_type,NEW.order_id,NEW.customer_external_id,
      NEW.external_operation_id,NEW.kind,NEW.currency,NEW.amount_minor,NEW.reverses_external_operation_id,NEW.occurred_at,
      NEW.evidence_id,NEW.created_at) IS DISTINCT FROM
    (OLD.id,OLD.project_id,OLD.source_namespace_id,OLD.program_id,OLD.resource_type,OLD.order_id,OLD.customer_external_id,
      OLD.external_operation_id,OLD.kind,OLD.currency,OLD.amount_minor,OLD.reverses_external_operation_id,OLD.occurred_at,
      OLD.evidence_id,OLD.created_at) OR (OLD.purchase_id IS NOT NULL AND NEW.purchase_id IS DISTINCT FROM OLD.purchase_id))) THEN
    RAISE EXCEPTION 'Immutable adjustment' USING ERRCODE='23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('partner.adjustment',NEW.project_id,
    NEW.source_namespace_id,NEW.resource_type,NEW.order_id)::text,0));
  IF TG_OP='INSERT' THEN
    IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
      PERFORM 1 FROM public.project WHERE id=NEW.project_id FOR SHARE;
    END IF;
    -- Sequence is per locked invoice, not wall-clock time or a random UUID.
    SELECT coalesce(max(a.receipt_sequence),0)+1 INTO NEW.receipt_sequence FROM partner.adjustment a
      WHERE (a.project_id,a.source_namespace_id,a.resource_type,a.order_id)=
        (NEW.project_id,NEW.source_namespace_id,NEW.resource_type,NEW.order_id);
    IF EXISTS (SELECT FROM partner.purchase b WHERE b.project_id=NEW.project_id
        AND b.source_namespace_id=NEW.source_namespace_id AND b.resource_type=NEW.resource_type
        AND b.external_resource_id=NEW.order_id AND b.program_id IS DISTINCT FROM NEW.program_id) OR EXISTS (
      SELECT FROM partner.reservation r WHERE r.project_id=NEW.project_id AND r.source_namespace_id=NEW.source_namespace_id
        AND NEW.resource_type='invoice' AND r.invoice_id=NEW.order_id AND r.program_id<>NEW.program_id) THEN
      RAISE EXCEPTION 'Resource belongs to another program' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT FROM public.source_namespace s WHERE s.project_id=NEW.project_id AND s.id=NEW.source_namespace_id
      AND s.provider='api' AND s.account_key='default') OR EXISTS (
    SELECT FROM partner.resource_owner o WHERE (o.project_id,o.source_namespace_id,o.resource_type,o.external_resource_id)=
      (NEW.project_id,NEW.source_namespace_id,NEW.resource_type,NEW.order_id)
      AND (o.engine<>'partner' OR (o.application_id IS NOT NULL AND NEW.state<>'review'))) OR
    (NEW.purchase_id IS NOT NULL AND NOT EXISTS (SELECT FROM partner.purchase b WHERE b.project_id=NEW.project_id
      AND b.id=NEW.purchase_id AND b.source_namespace_id=NEW.source_namespace_id AND b.external_resource_id=NEW.order_id
      AND b.resource_type=NEW.resource_type AND b.program_id=NEW.program_id)) THEN
    RAISE EXCEPTION 'Mismatched adjustment resource' USING ERRCODE='23514';
  END IF;
  IF NEW.state='pending' THEN RETURN NEW; END IF;
  FOR wallet IN SELECT DISTINCT c.participant_id COLLATE "C" AS participant_id,c.currency COLLATE "C" AS currency
    FROM partner.purchase b JOIN partner.commission c ON c.project_id=b.project_id AND c.event_id=b.event_id
    WHERE b.project_id=NEW.project_id AND b.source_namespace_id=NEW.source_namespace_id AND b.resource_type=NEW.resource_type
      AND b.external_resource_id=NEW.order_id AND b.program_id=NEW.program_id AND c.type='cash' ORDER BY 1,2 LOOP
    PERFORM partner.lock_wallet(NEW.project_id,wallet.participant_id,wallet.currency);
  END LOOP;
  IF NEW.state='review' THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT FROM partner.purchase b JOIN partner.event e ON e.project_id=b.project_id AND e.id=b.event_id
    JOIN partner.referral r ON r.project_id=e.project_id AND r.id=e.referral_id
    WHERE b.project_id=NEW.project_id AND b.id=NEW.purchase_id AND b.program_id=NEW.program_id AND b.currency=NEW.currency
      AND b.paid_minor=NEW.original_paid_minor AND e.outcome='processed' AND r.external_id=NEW.customer_external_id
      AND ((b.mode='offer' AND EXISTS (SELECT FROM partner.terms t WHERE t.project_id=e.project_id AND t.program_id=e.program_id
        AND t.id=e.metadata->>'termsId' AND t.version=NEW.version)) OR (b.mode='frozen' AND
        (e.rule_snapshot->'revision'=to_jsonb(NEW.version) OR EXISTS (SELECT FROM partner.order_evidence v
          WHERE v.project_id=e.project_id AND v.program_id=e.program_id AND v.order_id=NEW.order_id AND v.version=NEW.version
            AND v.external_id=r.external_id AND v.snapshot=e.metadata->'referralSnapshot'))))) THEN
    RAISE EXCEPTION 'Unproven adjustment purchase' USING ERRCODE='23514';
  END IF;
  SELECT a.remaining_paid_minor,a.application_sequence INTO previous,last_sequence FROM partner.adjustment a
    WHERE a.project_id=NEW.project_id AND a.purchase_id=NEW.purchase_id AND a.state='applied' ORDER BY a.application_sequence DESC LIMIT 1;
  previous := coalesce(previous,NEW.original_paid_minor);
  IF NEW.kind='restoration' THEN
    SELECT d.amount_minor-coalesce((SELECT sum(a.amount_minor) FROM partner.adjustment a WHERE a.project_id=d.project_id
      AND a.purchase_id=d.purchase_id AND a.state='applied' AND a.reverses_external_operation_id=d.external_operation_id),0)
      INTO debit FROM partner.adjustment d WHERE d.project_id=NEW.project_id AND d.purchase_id=NEW.purchase_id
        AND d.state='applied' AND d.kind<>'restoration' AND d.external_operation_id=NEW.reverses_external_operation_id;
    IF debit IS NULL OR debit<NEW.amount_minor THEN RAISE EXCEPTION 'Unproven restoration' USING ERRCODE='23514'; END IF;
  END IF;
  IF NEW.application_sequence IS DISTINCT FROM coalesce(last_sequence,0)+1 OR NEW.remaining_paid_minor IS DISTINCT FROM
    previous::numeric+(CASE WHEN NEW.kind='restoration' THEN NEW.amount_minor ELSE -NEW.amount_minor END) THEN
    RAISE EXCEPTION 'Invalid adjustment sequence' USING ERRCODE='23514';
  END IF;
  NEW.applied_at := clock_timestamp();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_adjustment BEFORE INSERT OR UPDATE OR DELETE ON partner.adjustment FOR EACH ROW EXECUTE FUNCTION partner.guard_adjustment();
--> statement-breakpoint
CREATE FUNCTION partner.guard_commission_delta() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM partner.adjustment a JOIN partner.purchase b ON b.project_id=a.project_id AND b.id=a.purchase_id
    JOIN partner.commission c ON c.project_id=b.project_id AND c.event_id=b.event_id
    WHERE a.project_id=NEW.project_id AND a.id=NEW.adjustment_id AND a.state='applied' AND c.id=NEW.commission_id
      AND c.type='cash' AND c.participant_id=NEW.participant_id AND c.currency=NEW.currency AND c.amount_minor=NEW.original_minor
      AND NEW.target_minor=div(2::numeric*c.amount_minor*a.remaining_paid_minor+a.original_paid_minor,2::numeric*a.original_paid_minor)
      AND NEW.previous_target_minor=div(2::numeric*c.amount_minor*(a.remaining_paid_minor::numeric+
          CASE WHEN a.kind='restoration' THEN -a.amount_minor ELSE a.amount_minor END)+a.original_paid_minor,2::numeric*a.original_paid_minor)) THEN
    RAISE EXCEPTION 'Commission delta differs from purchase' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_commission_delta BEFORE INSERT ON partner.commission_delta FOR EACH ROW EXECUTE FUNCTION partner.guard_commission_delta();
--> statement-breakpoint
CREATE TRIGGER immutable_delta BEFORE UPDATE OR DELETE ON partner.commission_delta FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE FUNCTION partner.require_deltas() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM partner.purchase b JOIN partner.commission c ON c.project_id=b.project_id AND c.event_id=b.event_id
    WHERE b.project_id=NEW.project_id AND b.id=NEW.purchase_id AND c.type='cash' AND c.amount_minor>0
      AND NOT EXISTS (SELECT FROM partner.commission_delta d WHERE d.project_id=c.project_id AND d.commission_id=c.id AND d.adjustment_id=NEW.id)) THEN
    RAISE EXCEPTION 'Incomplete adjustment posting' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER require_deltas AFTER INSERT OR UPDATE ON partner.adjustment DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.state='applied') EXECUTE FUNCTION partner.require_deltas();
--> statement-breakpoint
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA partner FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  app_role text := CASE current_user WHEN 'refref_migrator' THEN 'refref_app'
    WHEN 'refref_demo_migrator' THEN 'refref_demo' WHEN 'local_migrator' THEN 'local_app' END;
BEGIN
  IF app_role IS NOT NULL THEN
    EXECUTE format('GRANT SELECT ON partner.commission_net,partner.commission_decision,partner.commission_delta,
      partner.adjustment,partner.adjustment_admission,partner.payout,partner.payout_action,partner.payout_recipient TO %I', app_role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION partner.lock_wallet(text,text,text),partner.wallet_state(text,text,text),
      partner.require_settlement_actor(text,text,boolean) TO %I',app_role);
    EXECUTE format('GRANT INSERT ON partner.commission_decision,partner.commission_delta,partner.adjustment,partner.payout TO %I',app_role);
    EXECUTE format('GRANT UPDATE (state,reason,purchase_id,version,applied_at,application_sequence,policy,rounding_policy,original_paid_minor,
      remaining_paid_minor) ON partner.adjustment TO %I',app_role);
    EXECUTE format('GRANT UPDATE (status,assigned_to,execution_method,provider,execution_namespace,confirmed_by,confirmation_key,
      completed_at,external_reference,payment_and_no_refund_verified,rejected_by,reason,transfer_not_executed_verified) ON partner.payout TO %I',app_role);
    -- Required for SELECT FOR UPDATE; the original commission remains immutable.
    EXECUTE format('GRANT UPDATE (updated_at) ON partner.commission TO %I',app_role);
  END IF;
END;
$$;
