import type postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "./disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "./tenant-world.js";

let cluster: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => { cluster = await startPostgres(); });
afterAll(async () => { await cluster?.close(); });

async function fixture(name: string) {
  const sql = await migratedDatabase(cluster, name);
  await createTenantWorld(sql);
  await sql`INSERT INTO partner.purchase_domain (id,project_id,engine,evidence) VALUES
    ('shop','p1-project','native','verified shop'), ('channel','p1-project','partner','verified channel')`;
  await sql`INSERT INTO partner.purchase_scope (project_id,participant_id,domain_id) VALUES
    ('p1-project','p1-referee','shop'), ('p1-project','p1-referrer','channel')`;
  return sql;
}

async function enableMixed(sql: postgres.Sql) {
  await sql`INSERT INTO partner.project_policy (project_id,ingress,customer_kind,mixed_evidence)
    VALUES ('p1-project','mixed','individual','approved separate customer domains')`;
  await sql`INSERT INTO partner.event_definition (id,type,name) VALUES ('purchase-id','purchase','Purchase')`;
  await sql`INSERT INTO partner.program (id,project_id,template_id,name,mode,status)
    VALUES ('partner-one','p1-project','single-sided','One','classic','active')`;
}

// Both sessions have already acquired their own connection when the barrier opens.
async function race(name: string, a: (tx: postgres.TransactionSql) => Promise<unknown>,
  b: (tx: postgres.TransactionSql) => Promise<unknown>) {
  const gate = Promise.withResolvers<void>();
  let ready = 0;
  const contenders = [a, b].map((write) => cluster.connect(name).begin(async (tx) => {
    await tx`SELECT 1`;
    if (++ready === 2) gate.resolve();
    await gate.promise;
    await write(tx);
  }));
  return Promise.allSettled(contenders);
}

async function collide(...args: Parameters<typeof race>) {
  const results = await race(...args);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "23505" } });
}

type Connection = postgres.Sql | postgres.TransactionSql;
function nativeCode(sql: Connection, value: string, project: string) {
  return sql`INSERT INTO public.referral_code (id,project_id,code,participant_id,program_id)
    VALUES (${value},${project + "-project"},${value},${project + "-referee"},${project + "-program"})`;
}
function classicCode(sql: Connection, value: string) {
  return sql`INSERT INTO partner.code (id,project_id,program_id,participant_id,code)
    VALUES (${value},'p1-project','partner-one','p1-referrer',${value})`;
}

it("arbitrates global codes without folding native lookup or recycling a disabled code", async () => {
  const sql = await fixture("codes");
  await enableMixed(sql);
  const spellings = await race("codes", (tx) => nativeCode(tx, "Case123", "p2"),
    (tx) => nativeCode(tx, "case123", "p3"));
  expect(spellings.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(await sql`SELECT code,participant_id FROM public.referral_code
    WHERE lower(code)='case123' ORDER BY code COLLATE "C"`).toMatchObject([
    { code: "Case123", participant_id: "p2-referee" },
    { code: "case123", participant_id: "p3-referee" },
  ]);
  await expect(classicCode(sql, "case123")).rejects.toMatchObject({ code: "23505" });
  await collide("codes", (tx) => nativeCode(tx, "Abc1234567", "p1"), (tx) => classicCode(tx, "abc1234567"));
  expect(await sql`SELECT engine FROM partner.code_key WHERE normalized='abc1234567'`).toHaveLength(1);
  await classicCode(sql, "reserved");
  await sql`INSERT INTO public.participant (id,project_id,kind,external_id,provenance)
    VALUES ('p1-extra','p1-project','individual','extra','{}')`;
  await collide("codes", (tx) => tx`UPDATE partner.code SET is_active=false WHERE id='reserved'`,
    (tx) => tx`INSERT INTO public.referral_code (id,project_id,code,participant_id,program_id)
      VALUES ('extra-code','p1-project','RESERVED','p1-extra','p1-program')`);
  expect(await sql`SELECT is_active FROM partner.code WHERE id='reserved'`).toMatchObject([{ is_active: false }]);
  await expect(sql`UPDATE partner.code SET code='reused' WHERE id='reserved'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`DELETE FROM partner.code WHERE id='reserved'`).rejects.toMatchObject({ code: "23514" });
});

async function nativeSale(tx: postgres.TransactionSql, key: string, type = "order", project = "p1", buyer = "referee", source = `${project}-namespace`) {
  const id = `${project}-${type}-${key}`;
  await tx`INSERT INTO public.event (id,project_id,participant_id,type,source_namespace_id,source_event_id,
    occurred_at,normalized_facts,facts_hash,qualifying,processing_state)
    VALUES (${id},${project + "-project"},${project + "-" + buyer},'purchase',${source},
      ${type + "-paid:" + key},now(),'{}','facts',true,'complete')`;
  await tx`INSERT INTO public.purchase (id,project_id,event_id,participant_id,source_namespace_id,resource_type,
    external_resource_id,paid_at,currency,currency_exponent,paid_amount_minor,tax_minor,commissionable_amount_minor)
    VALUES (${id},${project + "-project"},${id},${project + "-" + buyer},${source},
      ${type},${key},now(),'USD',2,100,0,100)`;
}
async function partnerSale(tx: postgres.TransactionSql, key: string, buyer = "p1-referrer", project = "p1-project", source = "p1-namespace", id = key) {
  await tx`INSERT INTO partner.event (id,project_id,participant_id,definition_id,mode,profile,transport,
    business_key,metadata,rule_snapshot,outcome) VALUES (${id},${project},${buyer},'purchase-id','classic','partner','api',
      ${key},jsonb_build_object('schemaVersion',1,'orderId',${key}::text,'orderAmount',1),
      '{"revision":null,"rules":[]}','processed')`;
  await tx`INSERT INTO partner.purchase (id,project_id,event_id,buyer_id,source_namespace_id,resource_type,
    external_resource_id,mode,paid_minor,currency)
    VALUES (${id},${project},${id},${buyer},${source},'order',${key},'classic',100,'USD')`;
}
function adjustment(sql: Connection, project: string, key: string) {
  return sql`INSERT INTO public.purchase_adjustment (id,project_id,source_namespace_id,external_operation_id,
    resource_type,external_resource_id,kind,occurred_at,currency,eligible_base_delta_minor,actor,reason,evidence,
    facts_hash,processing_reason) VALUES (${project + key},${project + "-project"},${project + "-namespace"},${key},
    'order',${key},'refund',now(),'USD',-10,'system:test','refund','{}','facts','purchase_not_found')`;
}

it("sameSaleTwoIngresses: one root, rollback of the losing event, independent native types", async () => {
  const sql = await fixture("sales");
  await sql.begin((tx) => nativeSale(tx, "earlier"));
  expect(await sql`SELECT * FROM partner.resource_owner`).toHaveLength(0);
  await enableMixed(sql);
  await expect(sql.begin((tx) => partnerSale(tx, "earlier"))).rejects.toMatchObject({ code: "23505" });
  await collide("sales", (tx) => nativeSale(tx, "same"), (tx) => partnerSale(tx, "same"));
  expect(await sql`SELECT id FROM public.purchase WHERE external_resource_id='same'
    UNION ALL SELECT id FROM partner.purchase WHERE external_resource_id='same'`).toHaveLength(1);
  expect(await sql`SELECT id FROM public.event WHERE source_event_id='order-paid:same'
    UNION ALL SELECT id FROM partner.event WHERE business_key='same'`).toHaveLength(1);
  await sql.begin((tx) => nativeSale(tx, "other"));
  await sql.begin((tx) => nativeSale(tx, "other", "invoice"));
  expect(await sql`SELECT * FROM partner.resource_owner WHERE external_resource_id='other' AND engine='native'`)
    .toHaveLength(2);
  await sql.begin((tx) => partnerSale(tx, "partner-root"));
  await expect(sql.begin((tx) => nativeSale(tx, "partner-root"))).rejects.toMatchObject({ code: "23505" });
  expect(await sql`SELECT id FROM public.event WHERE source_event_id='order-paid:partner-root'`).toHaveLength(0);
  await expect(adjustment(sql, "p1", "partner-root")).rejects.toMatchObject({ code: "23505" });
  await collide("sales", (tx) => adjustment(tx, "p1", "correction"), (tx) => partnerSale(tx, "correction"));
  expect(await sql`SELECT id FROM public.purchase_adjustment WHERE external_resource_id='correction'
    UNION ALL SELECT id FROM partner.event WHERE business_key='correction'`).toHaveLength(1);
  await adjustment(sql, "p1", "pending");
  await expect(sql.begin((tx) => partnerSale(tx, "pending"))).rejects.toMatchObject({ code: "23505" });
  await sql.begin((tx) => nativeSale(tx, "pending"));
  expect(await sql`SELECT purchase_id FROM partner.resource_owner WHERE external_resource_id='pending'`)
    .toMatchObject([{ purchase_id: "p1-order-pending" }]);
  await sql`INSERT INTO partner.resource_alias (project_id,source_namespace_id,resource_type,external_resource_id,
    root_type,root_id,evidence) VALUES ('p1-project','p1-namespace','invoice','old','order','partner-root','imported key pair')`;
  await expect(sql.begin((tx) => nativeSale(tx, "old", "invoice"))).rejects.toMatchObject({ code: "23505" });
  expect(await sql`SELECT purchase_id FROM partner.resource_owner WHERE external_resource_id='old'`)
    .toMatchObject([{ purchase_id: "partner-root" }]);
  await sql`INSERT INTO partner.resource_alias (project_id,source_namespace_id,resource_type,external_resource_id,
    root_type,root_id,evidence) VALUES ('p1-project','p1-namespace','order','old-native','invoice','other','proven alias')`;
  // Native adjustments are keyed by the exact canonical purchase. An alias
  // cannot become a permanently pending second native resource.
  await expect(adjustment(sql, "p1", "old-native")).rejects.toMatchObject({ code: "23505" });
  await expect(sql`INSERT INTO partner.resource_alias (project_id,source_namespace_id,resource_type,external_resource_id,
    root_type,root_id,evidence) VALUES ('p1-project','p1-namespace','order','chained','invoice','old','second alias')`)
    .rejects.toMatchObject({ code: "23503" });
  await expect(sql.begin((tx) => nativeSale(tx, "bypass", "order", "p1", "referrer"))).rejects.toMatchObject({ code: "23514" });
  await expect(sql.begin((tx) => partnerSale(tx, "bypass", "p1-referee"))).rejects.toMatchObject({ code: "23514" });
  await expect(sql`UPDATE partner.purchase_scope SET domain_id='shop' WHERE participant_id='p1-referrer'`)
    .rejects.toMatchObject({ code: "23514" });

  await expect(sql`INSERT INTO partner.resource_alias(project_id,source_namespace_id,resource_type,external_resource_id,
    root_type,root_id,evidence) VALUES ('p1-project','p1-namespace','invoice','unproven','order','partner-root',' ')`)
    .rejects.toMatchObject({ code: "23514" });
  await sql`INSERT INTO public.source_namespace(id,project_id,provider,account_key) VALUES
    ('second-source','p1-project','stripe','shop'),('sandbox-source','p1-sandbox','api','default')`;
  await sql`INSERT INTO partner.project_policy(project_id,ingress,customer_kind) VALUES ('p1-sandbox','partner','individual')`;
  await sql`INSERT INTO public.participant(id,project_id,kind,external_id,provenance)
    VALUES ('sandbox-buyer','p1-sandbox','individual','p1-external-referrer','{}')`;
  await sql.begin(tx => nativeSale(tx, "partner-root", "order", "p1", "referee", "second-source"));
  await sql.begin(tx => partnerSale(tx, "partner-root", "sandbox-buyer", "p1-sandbox", "sandbox-source", "sandbox-sale"));
  expect(await sql`SELECT project_id,source_namespace_id,engine FROM partner.resource_owner
    WHERE external_resource_id='partner-root' ORDER BY source_namespace_id`).toEqual([
    { project_id: "p1-project", source_namespace_id: "p1-namespace", engine: "partner" },
    { project_id: "p1-sandbox", source_namespace_id: "sandbox-source", engine: "partner" },
    { project_id: "p1-project", source_namespace_id: "second-source", engine: "native" },
  ]);
});

it("does not admit an old snapshot as native-only after mixed activation", async () => {
  const sql = await fixture("snapshot");
  const stale = cluster.connect("snapshot");
  await expect(stale.begin("isolation level repeatable read", async (tx) => {
    await tx`SELECT id FROM public.project WHERE id='p1-project'`;
    await enableMixed(sql);
    await nativeSale(tx, "stale", "order", "p1", "referrer");
  })).rejects.toMatchObject({ code: "40001" });
  expect(await sql`SELECT id FROM public.event WHERE project_id='p1-project'`).toHaveLength(0);
  await sql.begin((tx) => nativeSale(tx, "stale"));
  expect(await sql`SELECT engine FROM partner.resource_owner WHERE external_resource_id='stale'`)
    .toMatchObject([{ engine: "native" }]);
});

it("requires a fixed, complete mixed map, not an unlinked historical purchase", async () => {
  const sql = await fixture("unknownhistory");
  await sql`INSERT INTO partner.project_policy (project_id,ingress,customer_kind) VALUES ('p1-project','partner','individual')`;
  await sql`INSERT INTO partner.event_definition (id,type,name) VALUES ('purchase-id','purchase','Purchase')`;
  await sql`INSERT INTO partner.event (id,project_id,definition_id,mode,profile,transport,outcome)
    VALUES ('legacy','p1-project','purchase-id','classic','unknown','unknown','unknown')`;
  await expect(sql`UPDATE partner.project_policy SET ingress='mixed',mixed_evidence='mapped' WHERE project_id='p1-project'`)
    .rejects.toMatchObject({ code: "23514" });
  expect(await sql`SELECT ingress FROM partner.project_policy`).toMatchObject([{ ingress: "partner" }]);
});

it("does not activate mixed when an earlier partner referral points to a native buyer", async () => {
  const sql = await fixture("overlap");
  await sql`INSERT INTO partner.project_policy (project_id,ingress,customer_kind) VALUES ('p1-project','partner','individual')`;
  await sql`INSERT INTO partner.referral (id,project_id,referrer_id,external_id)
    VALUES ('ref','p1-project','p1-referrer','p1-external-referee')`;
  await expect(sql`UPDATE partner.project_policy SET ingress='mixed',mixed_evidence='mapped' WHERE project_id='p1-project'`)
    .rejects.toMatchObject({ code: "23514" });
  expect(await sql`SELECT ingress FROM partner.project_policy`).toMatchObject([{ ingress: "partner" }]);
});

it("reconciles active native manifests at activation without discarding superseded facts", async () => {
  const sql = await fixture("manifest");
  await sql.begin((tx) => nativeSale(tx, "previous"));
  const evidence = async (id: string, keys: string, supersedes: string | null) => {
    await sql`INSERT INTO public.paid_history_evidence (id,project_id,participant_id,source_namespace_id,source_evidence_id,
      covered_from,covered_through,purchase_keys,complete,source_snapshot,supersedes_evidence_id,facts_hash)
      VALUES (${id},'p1-project','p1-referee','p1-namespace',${id},'2020-01-01',now(),${keys}::text::jsonb,
        true,'{}',${supersedes},'hash')`;
    await sql`INSERT INTO public.paid_history_namespace (id,project_id,evidence_id,source_namespace_id)
      VALUES (${id},'p1-project',${id},'p1-namespace')`;
  };
  await evidence("partial", "[]", null);
  await expect(enableMixed(sql)).rejects.toMatchObject({ code: "23514" });
  await evidence("full", '[{"resourceType":"order","externalResourceId":"previous"}]', "partial");
  await enableMixed(sql);
  expect(await sql`SELECT purchase_id FROM partner.resource_owner`).toMatchObject([{ purchase_id: "p1-order-previous" }]);
  await sql`INSERT INTO public.participant (id,project_id,kind,external_id,provenance)
    VALUES ('late-buyer','p1-project','individual','new-id','{}')`;
  await expect(sql`INSERT INTO partner.purchase_scope (project_id,participant_id,domain_id)
    VALUES ('p1-project','late-buyer','shop')`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`INSERT INTO partner.purchase_domain (id,project_id,engine,evidence)
    VALUES ('late','p1-project','native','unreviewed')`).rejects.toMatchObject({ code: "23514" });
});

it("a second owner or external ID cannot turn a frozen buyer into a native first purchase", async () => {
  const sql = await fixture("frozenbuyer");
  await sql`INSERT INTO public.participant (id,project_id,kind,external_id,provenance) VALUES
    ('org','p1-project','group','tenant-original','{}'), ('alias','p1-project','group','tenant-renamed','{}')`;
  await sql`INSERT INTO partner.purchase_scope (project_id,participant_id,domain_id) VALUES
    ('p1-project','org','channel'), ('p1-project','alias','channel')`;
  await sql`INSERT INTO partner.project_policy (project_id,ingress,customer_kind) VALUES ('p1-project','partner','group')`;
  await sql`INSERT INTO partner.identity (project_id,participant_id,kind,origin,external_id)
    VALUES ('p1-project','org','group','tenant','tenant-original')`;
  await sql`INSERT INTO partner.program (id,project_id,template_id,name,mode,status)
    VALUES ('partner-one','p1-project','single-sided','One','frozen','active')`;
  await classicCode(sql, "verified");
  await sql`INSERT INTO partner.referral (id,project_id,program_id,referrer_id,external_id,code_id,applied_code)
    VALUES ('ref','p1-project','partner-one','p1-referrer','tenant-original','verified','verified')`;
  await sql`INSERT INTO partner.event_definition (id,type,name) VALUES ('purchase-id','purchase','Purchase')`;
  await sql.begin(async (tx) => {
    await tx`INSERT INTO partner.event (id,project_id,program_id,participant_id,referral_id,code_id,definition_id,
      mode,profile,transport,occurred_at,business_key,outcome,metadata)
      VALUES ('paid','p1-project','partner-one','org','ref','verified','purchase-id','frozen','partner','api',now(),
        'frozen-root','processed','{"schemaVersion":2,"source":"api","orderId":"frozen-root","orderAmountMinor":100,
          "currency":"USD","referralSnapshot":{"schemaVersion":1,"calculationVersion":1,"firstPaidOnly":true,
          "attribution":{"productId":"p1-project","programId":"partner-one","codeId":"verified","codeValue":"verified",
          "referrerParticipantId":"p1-referrer"},"commission":{"rules":[]},"pricing":{"baseAmountMinor":100,
          "discountAmountMinor":0,"payableAmountMinor":100,"currency":"USD"}}}')`;
    await tx`INSERT INTO partner.purchase (id,project_id,event_id,program_id,buyer_id,mode,source_namespace_id,
      resource_type,external_resource_id,paid_minor,currency,first_paid_only)
      VALUES ('root','p1-project','paid','partner-one','org','frozen','p1-namespace','order','frozen-root',100,'USD',true)`;
    await tx`INSERT INTO partner.first_claim (project_id,buyer_id,event_id) VALUES ('p1-project','org','paid')`;
  });
  await sql`UPDATE partner.project_policy SET ingress='mixed',mixed_evidence='verified disjoint domains'
    WHERE project_id='p1-project'`;
  for (const [buyer, owner] of [["org", "p1-referee"], ["alias", "p1-referrer"]] as const) {
    await expect(sql`INSERT INTO public.event (id,project_id,participant_id,actor_participant_id,type,source_namespace_id,
      source_event_id,occurred_at,normalized_facts,facts_hash,qualifying,processing_state)
      VALUES (${buyer},'p1-project',${buyer},${owner},'purchase','p1-namespace','order-paid:new',now(),'{}','facts',true,'complete')`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(sql`INSERT INTO public.paid_history_evidence (id,project_id,participant_id,source_namespace_id,source_evidence_id,
      covered_from,covered_through,purchase_keys,complete,source_snapshot,facts_hash)
      VALUES (${buyer},'p1-project',${buyer},'p1-namespace',${buyer},'2020-01-01',now(),'[]',true,'{}','hash')`)
      .rejects.toMatchObject({ code: "23514" });
  }
  expect(await sql`SELECT buyer_id FROM partner.first_claim`).toMatchObject([{ buyer_id: "org" }]);
  expect(await sql`SELECT id FROM public.event WHERE type='purchase'`).toHaveLength(0);
});

it("rejects incomplete activation, partner-only generic intake and adjustments; leaves U-only alone", async () => {
  const sql = await fixture("policies");
  await adjustment(sql, "p1", "pending");
  await expect(enableMixed(sql)).rejects.toMatchObject({ code: "23514" });
  await expect(sql`INSERT INTO partner.project_policy (project_id,ingress,customer_kind,mixed_evidence)
    VALUES ('p2-project','mixed','individual','no customer map')`).rejects.toMatchObject({ code: "23514" });
  await sql`INSERT INTO partner.project_policy (project_id,ingress,customer_kind) VALUES ('p2-project','partner','group')`;
  await expect(sql.begin((tx) => nativeSale(tx, "sale", "order", "p2"))).rejects.toMatchObject({ code: "23514" });
  await expect(adjustment(sql, "p2", "change")).rejects.toMatchObject({ code: "23514" });
  await sql.begin((tx) => nativeSale(tx, "sale", "order", "p3"));
  await adjustment(sql, "p3", "change");
  expect(await sql`SELECT id FROM public.purchase WHERE project_id='p3-project'`).toMatchObject([{ id: "p3-order-sale" }]);
  expect(await sql`SELECT * FROM partner.resource_owner`).toHaveLength(0);
  await sql`INSERT INTO public.participant (id,project_id,kind,external_id,provenance)
    VALUES ('tenant','p2-project','group','protected','{}')`;
  await sql`INSERT INTO partner.identity (project_id,participant_id,kind,origin,external_id)
    VALUES ('p2-project','tenant','group','tenant','protected')`;
  await expect(sql`INSERT INTO public.participant_rekey (id,project_id,participant_id,kind,previous_external_id,new_external_id,principal)
    VALUES ('rename','p2-project','tenant','group','protected','other','user:owner-a-user')`)
    .rejects.toMatchObject({ code: "23514" });
});
