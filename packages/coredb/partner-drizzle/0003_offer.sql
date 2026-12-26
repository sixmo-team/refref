-- Guard input for the separate partner chain, after table generation. A
-- reservation never expires implicitly. A released invoice stays fenced.
CREATE FUNCTION partner.guard_reservation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  original jsonb;
  scope jsonb;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Reservation history required' USING ERRCODE='23514'; END IF;
  IF TG_OP='INSERT' THEN
    -- A transaction with an older snapshot must observe the activation fence.
    IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
      PERFORM 1 FROM public.project WHERE id=NEW.project_id FOR SHARE;
    END IF;
    IF NEW.phase<>'reserved' OR NOT EXISTS (
      SELECT FROM partner.offer_admission a
        JOIN partner.terms t ON (t.project_id,t.program_id,t.id)=(a.project_id,a.program_id,a.terms_id)
        JOIN partner.program g ON (g.project_id,g.id,g.version)=(t.project_id,t.program_id,t.version)
        JOIN partner.code c ON c.project_id=t.project_id AND c.program_id=g.id
        JOIN partner.acceptance j ON (j.project_id,j.program_id,j.terms_id,j.participant_id)=(t.project_id,g.id,t.id,c.participant_id)
        JOIN partner.project_policy p ON p.project_id=t.project_id
        JOIN partner.identity i ON i.project_id=p.project_id AND i.kind='group' AND i.origin='tenant'
        JOIN public.source_namespace s ON s.project_id=p.project_id AND s.provider='api' AND s.account_key='default'
        WHERE (a.project_id,a.program_id,a.terms_id)=(NEW.project_id,NEW.program_id,NEW.terms_id)
          AND a.enabled AND g.mode='offer' AND g.status='active' AND g.server_tracking AND t.mode='offer'
          AND c.is_active AND c.id=NEW.code_id AND c.participant_id=NEW.offer->>'referrerParticipantId'
          AND c.code=NEW.offer->>'canonicalCode' AND t.economics=g.approved_economics
          AND (NEW.offer-ARRAY['codeId','termsId','referrerParticipantId','canonicalCode'])=t.economics
          AND s.id=NEW.source_namespace_id AND p.ingress='partner' AND p.customer_kind='group'
          AND i.participant_id=NEW.buyer_id AND i.external_id=NEW.request->>'customerExternalId'
          AND (NOT (NEW.offer->>'firstPaidOnly')::boolean OR NEW.request->>'paidHistory'='none')
    ) THEN RAISE EXCEPTION 'Unapproved reservation' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  original := to_jsonb(OLD)-ARRAY['phase','updated_at','closure'];
  scope := jsonb_build_object('reservationId',OLD.id,'productId',OLD.project_id,'programId',OLD.program_id,
    'customerExternalId',OLD.request->>'customerExternalId');
  IF OLD.phase='reserved' AND NEW.phase='bound' THEN
    IF (original-ARRAY['binding','invoice_id']) IS DISTINCT FROM
         (to_jsonb(NEW)-ARRAY['phase','updated_at','closure','binding','invoice_id']) OR
       (NEW.binding @> scope AND NEW.binding->>'currency'='RUB'
       AND (OLD.offer->'accessGrant'='null'::jsonb OR (NEW.binding->>'agreedMinor'='0'
         AND OLD.offer#>>'{accessGrant,benefitTerm}' ~ '^P[1-9][0-9]{0,3}[DMY]$'
         AND ((NEW.binding->>'periodStart')::timestamptz AT TIME ZONE 'UTC') +
           (OLD.offer#>>'{accessGrant,benefitTerm}')::interval = ((NEW.binding->>'periodEnd')::timestamptz AT TIME ZONE 'UTC')))
       AND NEW.binding->>'periodStart'=OLD.request->>'periodStart'
       AND (NEW.binding->>'periodEnd')::timestamptz>(NEW.binding->>'periodStart')::timestamptz
       AND (NEW.binding->>'agreedMinor')::bigint>=0) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid invoice binding' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.phase NOT IN ('reserved','bound') OR original IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['phase','updated_at','closure'])
    OR NOT ((NEW.phase='released' AND (NEW.closure @> scope AND NEW.closure @>
        '{"unpaid":true,"noLiveLink":true,"noLiveBenefit":true,"noPayableInvoice":true}'::jsonb
        AND btrim(NEW.closure->>'closureEvidenceId')<>'' AND NEW.closure->>'closedAt' IS NOT NULL) IS TRUE)
      OR (NEW.phase='consumed' AND EXISTS (SELECT FROM partner.application a WHERE a.project_id=OLD.project_id
          AND a.reservation_id=OLD.id AND (a.kind='grant')=(OLD.phase='reserved')))) THEN
    RAISE EXCEPTION 'Invalid reservation transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_reservation BEFORE INSERT OR UPDATE OR DELETE ON partner.reservation FOR EACH ROW EXECUTE FUNCTION partner.guard_reservation();
--> statement-breakpoint
CREATE FUNCTION partner.fence_invoice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO partner.resource_owner (project_id,source_namespace_id,resource_type,external_resource_id,engine,reservation_id)
    VALUES (NEW.project_id,NEW.source_namespace_id,'invoice',NEW.invoice_id,'partner',NEW.id);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fence_invoice AFTER UPDATE ON partner.reservation FOR EACH ROW WHEN (NEW.phase='bound') EXECUTE FUNCTION partner.fence_invoice();
--> statement-breakpoint
CREATE TRIGGER immutable_application BEFORE UPDATE OR DELETE ON partner.application FOR EACH ROW EXECUTE FUNCTION partner.immutable_fact();
--> statement-breakpoint
CREATE FUNCTION partner.consume_application() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r partner.reservation%ROWTYPE;
  grant_term text;
  starts timestamp;
  ends timestamp;
BEGIN
  SELECT * INTO STRICT r FROM partner.reservation WHERE project_id=NEW.project_id AND id=NEW.reservation_id FOR UPDATE;
  IF (NEW.proof->>'productId',NEW.proof->>'programId',NEW.proof->>'customerExternalId',NEW.invoice_id) IS DISTINCT FROM
     (r.project_id,r.program_id,r.request->>'customerExternalId',r.invoice_id) THEN
    RAISE EXCEPTION 'Mismatched application scope' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='grant' THEN
    grant_term := r.offer#>>'{accessGrant,benefitTerm}';
    starts := (NEW.proof->>'startsAt')::timestamptz AT TIME ZONE 'UTC';
    ends := (NEW.proof->>'endsAt')::timestamptz AT TIME ZONE 'UTC';
    IF (r.phase='reserved' AND r.offer#>>'{accessGrant,closedPlanRef}'=NEW.proof->>'closedPlanRef'
      AND r.request->>'periodStart'=NEW.proof->>'startsAt' AND grant_term ~ '^P[1-9][0-9]{0,3}[DMY]$'
      AND starts+grant_term::interval=ends) IS NOT TRUE THEN
      RAISE EXCEPTION 'Closed plan assignment differs' USING ERRCODE='23514';
    END IF;
  ELSIF (r.phase='bound' AND NEW.proof->>'currency'='RUB' AND NEW.proof->>'paidMinor'=r.binding->>'agreedMinor'
    AND (r.offer->'accessGrant'='null'::jsonb OR NEW.kind='zero')
    AND NEW.proof->>'confirmedAt' IS NOT NULL AND (NEW.proof->>'paidMinor'='0')=(NEW.kind='zero')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invoice not confirmed in full' USING ERRCODE='23514';
  ELSIF NEW.kind='zero' THEN
    UPDATE partner.resource_owner SET reservation_id=NULL, application_id=NEW.id
      WHERE project_id=r.project_id AND source_namespace_id=r.source_namespace_id AND resource_type='invoice'
        AND external_resource_id=r.invoice_id AND reservation_id=r.id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unowned zero invoice' USING ERRCODE='23514'; END IF;
  ELSIF NOT EXISTS (SELECT FROM partner.purchase b JOIN partner.event e ON e.project_id=b.project_id AND e.id=b.event_id
      JOIN partner.resource_owner o ON o.project_id=b.project_id AND o.purchase_id=b.id AND o.engine='partner'
      WHERE b.id=NEW.purchase_id AND b.project_id=r.project_id AND b.mode='offer' AND b.external_resource_id=r.invoice_id
        AND e.metadata->>'reservationId'=r.id AND e.occurred_at=(NEW.proof->>'confirmedAt')::timestamptz
        AND b.paid_minor::text=NEW.proof->>'paidMinor' AND o.resource_type='invoice' AND o.external_resource_id=r.invoice_id) THEN
    RAISE EXCEPTION 'Unowned paid invoice' USING ERRCODE='23514';
  END IF;
  UPDATE partner.reservation SET phase='consumed',updated_at=now() WHERE project_id=r.project_id AND id=r.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER consume_application AFTER INSERT ON partner.application FOR EACH ROW EXECUTE FUNCTION partner.consume_application();
