import { expect, it, onTestFinished } from "vitest";
import { startPostgres } from "./disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "./tenant-world.js";

it("noCrossSettlement: runtime cannot forge history, rewrite evidence or settle the other engine", async () => {
  const cluster = await startPostgres();
  onTestFinished(() => cluster.close());
  const sql = await migratedDatabase(cluster, "settlement");
  await createTenantWorld(sql);
  await sql`INSERT INTO partner.project_policy(project_id,ingress,customer_kind) VALUES
    ('p1-project','partner','individual'),('p3-project','partner','individual')`;
  await sql`INSERT INTO partner.program(id,project_id,template_id,name,mode,status) VALUES
    ('one','p1-project','single-sided','One','classic','active'),('three','p3-project','single-sided','Three','classic','active')`;
  await sql`INSERT INTO partner.owner(project_id,participant_id,user_id,verified_by,evidence) VALUES
    ('p1-project','p1-referrer','member-a-user','admin-a-user','test ownership')`;
  await sql`INSERT INTO partner.commission(id,project_id,program_id,participant_id,initial_status,type,currency,amount_minor) VALUES
    ('earned','p1-project','one','p1-referrer','approved','cash','RUB',300),
    ('foreign','p3-project','three','p3-referrer','approved','cash','RUB',300)`;
  // The runner's NOSUPERUSER/NOCREATEROLE owner can assume this database-local
  // group. Deliberately grant extra UPDATE/DELETE to exercise the guards too.
  await sql`GRANT USAGE ON SCHEMA partner TO pg_database_owner`;
  await sql`GRANT EXECUTE ON FUNCTION partner.lock_wallet(text,text,text),partner.wallet_state(text,text,text),
    partner.require_settlement_actor(text,text,boolean) TO pg_database_owner`;
  await sql`GRANT SELECT, UPDATE ON ALL TABLES IN SCHEMA public TO pg_database_owner`;
  await sql`GRANT INSERT ON public.reward_fulfillment TO pg_database_owner`;
  await sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA partner TO pg_database_owner`;
  const runtime = (query: string) => sql.begin(async tx => {
    await tx`SET LOCAL ROLE pg_database_owner`;
    return await tx.unsafe(query);
  });
  const invalid = (query: string, code = "23514") => expect(runtime(query)).rejects.toMatchObject({ code });
  const request = `INSERT INTO partner.payout(id,project_id,participant_id,requested_by,currency,amount_minor,idempotency_key,recipient)
    VALUES ('first','p1-project','p1-referrer','member-a-user','RUB',100,'op',
    jsonb_build_object('name','recipient','details','private','providedBy','member-a-user','providedAt',clock_timestamp()))`;
  await invalid(request.replace("'p1-project'", "'p3-project'"));
  await invalid(request.replace("100,'op'", "301,'op'"));
  await invalid(request.replace("'private'", "NULL"));
  const historical = request.replace("id,project_id", "import_evidence,id,project_id").replace("'first'", "'proof','history'")
    .replace("'op'", "'legacy'").replace("id,project_id", "created_at,updated_at,id,project_id")
    .replace("'history'", "'2024-01-01T00:00:00Z','2024-01-01T00:00:00Z','history'")
    .replace("clock_timestamp()", "'2024-01-01T00:00:00.004Z'");
  await invalid(historical);
  await runtime(request);
  await invalid(request.replace("'first'", "'duplicate'"), "23505");
  await invalid(`UPDATE partner.payout SET recipient=recipient||'{"details":"different"}'`);
  await invalid(`UPDATE partner.payout SET participant_id='p1-referee'`);
  await invalid(`UPDATE partner.payout SET status='completed'`);
  const claim = `UPDATE partner.payout SET status='processing',assigned_to='admin-a-user',execution_method='manual',
    provider='manual',execution_namespace='bank-a' WHERE id='first'`;
  await invalid(claim.replace("'bank-a'", "NULL"));
  await invalid(claim.replace("'admin-a-user'", "'member-a-user'"));
  await runtime(claim);
  await invalid(`UPDATE partner.payout SET status='rejected',rejected_by='admin-a-user',reason='uncertain'`);
  const complete = `UPDATE partner.payout SET status='completed',confirmed_by='admin-a-user',confirmation_key='ok',
    external_reference='reference',completed_at=clock_timestamp(),payment_and_no_refund_verified=true WHERE id='first'`;
  await invalid(complete.replace("'admin-a-user'", "'owner-a-user'"));
  await invalid(complete.replace("'reference'", "NULL"));
  await invalid(complete.replace("clock_timestamp()", "clock_timestamp()+interval '1 day'"));
  await runtime(complete);
  await invalid(`UPDATE partner.payout SET external_reference='edited'`);
  await invalid(`UPDATE partner.payout_action SET actor_id='owner-a-user'`);
  await invalid(`DELETE FROM partner.payout_action`);
  await invalid(`DELETE FROM partner.payout`);
  await runtime(request.replace("'first'", "'second'").replace("'op'", "'op2'"));
  await runtime(claim.replace("'first'", "'second'"));
  await invalid(complete.replace("'first'", "'second'"), "23505");
  await invalid(`UPDATE partner.commission SET amount_minor=400`);
  await invalid(`INSERT INTO partner.commission(id,project_id,program_id,participant_id,initial_status,type,currency,amount_minor)
    VALUES ('invented','p1-project','one','p1-referrer','approved','cash','RUB',300)`);
  const decide = `INSERT INTO partner.commission_decision(project_id,commission_id,participant_id,currency,status,actor_id)
    VALUES ('p1-project','earned','p1-referrer','RUB','rejected','admin-a-user')`;
  for (const change of [decide, decide.replace("'RUB'", "'USD'"), decide.replace("'earned'", "'foreign'"),
    decide.replace("'p1-referrer'", "'p1-referee'"), decide.replace("'rejected'", "'disbursed'")]) await invalid(change);
  await invalid(`INSERT INTO partner.adjustment_admission(project_id,program_id,version,policy,evidence)
    VALUES ('p1-project','one',1,'proportional','unapproved')`);
  const pending = `INSERT INTO partner.adjustment(id,project_id,program_id,source_namespace_id,resource_type,order_id,
    customer_external_id,currency,external_operation_id,kind,amount_minor,occurred_at,evidence_id,state,reason)
    VALUES ('adjust','p1-project','one','p1-namespace','order','sale','customer','RUB','refund1','refund',50,now(),'proof','pending','purchase_missing')`;
  await runtime(pending);
  await invalid(pending.replace("'adjust'", "'again'"), "23505");
  await invalid(`UPDATE partner.adjustment SET customer_external_id='other',state='review'`);
  await invalid(`UPDATE partner.adjustment SET state='applied',reason=null`);
  await invalid(`INSERT INTO partner.commission_delta(project_id,commission_id,adjustment_id,participant_id,currency,
    original_minor,previous_target_minor,target_minor,delta_minor) VALUES ('p1-project','foreign','adjust','p1-referrer','RUB',300,300,250,-50)`);
  await invalid(`INSERT INTO public.reward_fulfillment(id,project_id,reward_id,benefit_kind,method,status,reason)
    VALUES ('native','p1-project','earned','cash','manual','pending','awaiting_operator')`, "23503");
  expect(await sql`SELECT status,actor_id FROM partner.payout_action WHERE payout_id='first' ORDER BY sequence`)
    .toMatchObject([{ status: "requested", actor_id: "member-a-user" }, { status: "processing", actor_id: "admin-a-user" },
      { status: "completed", actor_id: "admin-a-user" }]);
  expect(await sql`SELECT id FROM public.reward_fulfillment`).toEqual([]);
  // Historical F used the transaction clock for created_at/updated_at but
  // the app clock for audit.at. Preserve that event even when it came later.
  const audit = `INSERT INTO partner.payout_action(project_id,participant_id,payout_id,currency,sequence,status,
    actor_id,created_at,evidence) VALUES ('p1-project','p1-referrer','history','RUB',1,'requested','member-a-user',
    '2024-01-01T00:00:00.005Z','{"source":"test archive"}')`;
  await expect(sql.begin(async tx => {
    await tx.unsafe(historical);
    await tx.unsafe(audit.replace("2024-01", "2999-01"));
  })).rejects.toMatchObject({ code: "23514" });
  await sql.begin(async tx => {
    await tx.unsafe(historical);
    await tx.unsafe(audit);
  });
  await invalid(audit);
  expect(await sql`SELECT a.created_at-p.updated_at=interval '5 milliseconds' AS preserved
      FROM partner.payout_action a JOIN partner.payout p ON p.id=a.payout_id WHERE p.id='history'`)
    .toMatchObject([{ preserved: true }]);
  await cluster.migrateDatabase("settlement");
  expect(await sql`SELECT status,net_minor::text FROM partner.commission_net WHERE id='earned'`)
    .toMatchObject([{ status: "approved", net_minor: "300" }]);
});
