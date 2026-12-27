CREATE OR REPLACE FUNCTION partner.wallet_state(project text, participant text, unit text)
RETURNS TABLE(eligible_minor numeric,reserved_minor numeric,completed_minor numeric,available_minor numeric,
  review_hold boolean,setoff_hold boolean,programs jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH wallet AS MATERIALIZED (
    SELECT id,program_id,event_id,net_minor,adjusted_minor,status FROM partner.commission_net
    WHERE project_id=project AND participant_id=participant AND currency=unit
      AND type='cash' AND disbursed_at IS NULL
  ), cash AS (
    SELECT * FROM wallet WHERE status='approved'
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
    -- Current approval determines earnings, not a previously funded loss.
    EXISTS (SELECT FROM wallet c JOIN partner.commission_delta d ON d.project_id=project AND d.commission_id=c.id
      JOIN partner.adjustment a ON a.project_id=d.project_id AND a.id=d.adjustment_id
      JOIN partner.adjustment_admission m ON m.project_id=a.project_id AND m.program_id=a.program_id AND m.version=a.version
      WHERE c.adjusted_minor<0 AND d.delta_minor<0 AND NOT m.allow_setoff
        AND (c.status='approved' OR EXISTS (SELECT FROM partner.commission h
          WHERE h.project_id=project AND h.id=c.id AND h.initial_status='approved')
          OR EXISTS (SELECT FROM partner.commission_decision h WHERE h.project_id=project AND h.commission_id=c.id
            AND h.status='approved' AND h.created_at<=a.applied_at))
        AND EXISTS (SELECT FROM outgoing x WHERE x.created_at<=a.applied_at)
        AND EXISTS (SELECT FROM earnings e WHERE e.program_id<>c.program_id AND e.earned>0)),breakdown
  FROM totals CROSS JOIN paid;
$$;
