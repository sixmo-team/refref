import { createRequire } from "node:module";
import { readMigrationFiles, type MigrationConfig } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "./disposable-postgres.js";
import { createTenantWorld, migratedDatabase } from "./tenant-world.js";

const { migrationChains } = createRequire(import.meta.url)("../scripts/migrate.mjs") as {
  migrationChains: (MigrationConfig & { migrationsSchema: string; migrationsTable: string })[];
};
let cluster: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => { cluster = await startPostgres(); });
afterAll(async () => { await cluster?.close(); });

function tables(sql: postgres.Sql) {
  return sql`SELECT schemaname, tablename FROM pg_tables
    WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2`;
}

it("fresh + repeated + foreign lineage", async () => {
  await cluster.createDatabase("fresh");
  await cluster.createDatabase("foreign");
  const fresh = cluster.connect("fresh");
  const foreign = cluster.connect("foreign");
  await foreign`CREATE TABLE public.org (id text PRIMARY KEY)`;
  const before = await tables(foreign);
  await expect(cluster.migrateDatabase("foreign")).rejects.toThrow(/lineage/);
  expect(await tables(foreign)).toEqual(before);
  expect(await foreign`SELECT to_regnamespace('drizzle') AS journal, to_regnamespace('partner') AS partner`)
    .toMatchObject([{ journal: null, partner: null }]);
  await expect(cluster.migrateDatabase("unowned")).rejects.toThrow(/owned/);
  await Promise.all([cluster.migrateDatabase("fresh"), cluster.migrateDatabase("fresh")]);
  const initial = await tables(fresh);
  expect(initial).toEqual(expect.arrayContaining([
    { schemaname: "public", tablename: "program" },
    { schemaname: "partner", tablename: "project_policy" },
    { schemaname: "drizzle", tablename: "partner_migrations" },
  ]));
  await cluster.migrateDatabase("fresh");
  expect(await tables(fresh)).toEqual(initial);
  for (const chain of migrationChains) {
    const table = `${chain.migrationsSchema}.${chain.migrationsTable}`;
    const rows = await fresh`SELECT hash, created_at::text FROM ${fresh(table)} ORDER BY id`;
    expect([...rows]).toEqual(readMigrationFiles(chain).map(file => ({
      hash: file.hash, created_at: String(file.folderMillis),
    })));
  }
  expect(await fresh`SELECT * FROM partner.event_definition`).toHaveLength(0);
  expect(await fresh`SELECT * FROM partner.project_policy`).toHaveLength(0);
  // Simulate a changed guard in this clone only. A replay must not repair history.
  await fresh`UPDATE drizzle.partner_migrations SET hash='foreign' WHERE id=2`;
  await expect(cluster.migrateDatabase("fresh")).rejects.toThrow(/lineage/);
  expect(await fresh`SELECT hash FROM drizzle.partner_migrations WHERE id=2`).toMatchObject([{ hash: "foreign" }]);
});

it("rejects disabled native and partner triggers and crossed journals in a migrated clone", async () => {
  const sql = await migratedDatabase(cluster, "drift");
  for (const [table, trigger] of [
    ["public.project", "project_boundary_guard"],
    ["public.referral_code", "partner_reserve_code"],
    ["partner.code", "reserve_code"],
  ] as const) {
    await sql`ALTER TABLE ${sql(table)} DISABLE TRIGGER ${sql(trigger)}`;
    await expect(cluster.migrateDatabase("drift")).rejects.toThrow(/lineage/);
    await sql`ALTER TABLE ${sql(table)} ENABLE TRIGGER ${sql(trigger)}`;
  }
  await cluster.migrateDatabase("drift");
  await sql`ALTER TABLE partner.console_admission ALTER COLUMN enabled DROP NOT NULL`;
  await expect(cluster.migrateDatabase("drift")).rejects.toThrow(/lineage/);
  await sql`ALTER TABLE partner.console_admission ALTER COLUMN enabled SET NOT NULL`;
  await sql`UPDATE drizzle.partner_migrations SET hash=(SELECT hash FROM drizzle.__drizzle_migrations WHERE id=1) WHERE id=1`;
  await expect(cluster.migrateDatabase("drift")).rejects.toThrow(/lineage/);
  expect(await sql`SELECT p.hash=n.hash AS crossed FROM drizzle.partner_migrations p
    JOIN drizzle.__drizzle_migrations n USING(id) WHERE p.id=1`).toEqual([{ crossed: true }]);
});

it("reserves already issued native spellings when adding the partner chain", async () => {
  await cluster.createDatabase("upgrade");
  const sql = cluster.connect("upgrade");
  const [native] = migrationChains;
  if (!native) throw new Error("Missing upstream migration chain");
  await migrate(drizzle(sql), native);
  await createTenantWorld(sql);
  await sql`INSERT INTO public.referral_code (id,project_id,code,participant_id,program_id) VALUES
    ('upper','p1-project','Before','p1-referee','p1-program'),
    ('lower','p2-project','before','p2-referee','p2-program')`;
  await sql`ALTER TABLE public.project DISABLE TRIGGER project_boundary_guard`;
  await expect(cluster.migrateDatabase("upgrade")).rejects.toThrow(/lineage/);
  expect(await sql`SELECT to_regnamespace('partner') AS partner`).toMatchObject([{ partner: null }]);
  await sql`ALTER TABLE public.project ENABLE TRIGGER project_boundary_guard`;
  await cluster.migrateDatabase("upgrade");
  expect(await sql`SELECT user_id FROM partner.console_admission WHERE enabled EXCEPT SELECT id FROM public."user"`)
    .toHaveLength(0);
  expect(await sql`SELECT id FROM public."user" EXCEPT SELECT user_id FROM partner.console_admission WHERE enabled`)
    .toHaveLength(0);
  expect(await sql`SELECT engine FROM partner.code_key WHERE normalized='before'`).toMatchObject([{ engine: "native" }]);
  expect(await sql`SELECT id FROM public.referral_code WHERE code='Before'`).toMatchObject([{ id: "upper" }]);
  await sql`INSERT INTO partner.project_policy (project_id,ingress,customer_kind) VALUES ('p3-project','partner','individual')`;
  await sql`INSERT INTO partner.program (id,project_id,template_id,name,mode,status)
    VALUES ('later','p3-project','single-sided','Later','classic','active')`;
  await expect(sql`INSERT INTO partner.code (id,project_id,program_id,participant_id,code)
    VALUES ('collision','p3-project','later','p3-referrer','before')`).rejects.toMatchObject({ code: "23505" });
});

async function fixture(name: string) {
  const sql = await migratedDatabase(cluster, name);
  await createTenantWorld(sql);
  await sql`INSERT INTO partner.project_policy (project_id, ingress, customer_kind)
    VALUES ('p1-project','partner','individual'), ('p3-project','partner','individual')`;
  // An upstream program with this same opaque ID is NOT the classic program.
  await sql`INSERT INTO partner.program (id, project_id, template_id, name, mode, status, config) VALUES
    ('p1-program','p1-project','single-sided','One','classic','active',
      '{"widgetConfig":{"theme":"dark","triggerIcon":"zap","--primary":"#123456","--primary-foreground":"#eee",
       "--secondary":"blue","--secondary-foreground":"red","--muted":"#aaa","--muted-foreground":"#111",
       "shareMessage":"Чай","enabledPlatforms":["telegram"],"customExtension":true}}'),
    ('second','p1-project','double-sided','Two','frozen','active',null),
    ('third','p3-project','single-sided','Three','classic','active',null)`;
  await sql`INSERT INTO partner.code (id,project_id,program_id,participant_id,code) VALUES
    ('code','p1-project','p1-program','p1-referrer','classic'),
    ('frozen-code','p1-project','second','p1-referrer','frozen')`;
  await sql`INSERT INTO partner.event_definition (id,type,name) VALUES
    ('signup-id','signup','Signup'), ('purchase-id','purchase','Purchase'), ('extra-id','other','Custom')`;
  return sql;
}

it("classicIsNotNative: B signup, custom admission, web purchases and manual audit", async () => {
  const sql = await fixture("classic");
  await expect(sql`INSERT INTO partner.event_definition (id,type,name) VALUES ('other-id','signup','Signup')`)
    .rejects.toMatchObject({ code: "23505" });
  await sql`UPDATE partner.project_policy SET custom_definition_ids=ARRAY['extra-id'] WHERE project_id='p1-project'`;
  await sql`INSERT INTO partner.rule (id,project_id,program_id,origin,name,type,config)
    VALUES ('legacy','p1-project','p1-program','unresolved','Old','cash','{}')`;
  expect(await sql`SELECT priority,is_active FROM partner.rule WHERE id='legacy'`)
    .toMatchObject([{ priority: null, is_active: null }]);
  await sql`INSERT INTO partner.referral
    (id,project_id,program_id,referrer_id,external_id,code_id,applied_code)
    VALUES ('ref','p1-project','p1-program','p1-referrer','p1-external-referee','code','classic')`;
  const signup = (id: string, project: string, program: string | null, profile = "direct") => sql`
    INSERT INTO partner.event (id,project_id,program_id,participant_id,referral_id,code_id,
      definition_id,mode,profile,transport,rule_snapshot)
    VALUES (${id},${project},${program},${project === "p1-project" ? "p1-referee" : "p3-referee"},
      'ref','code','signup-id','classic',${profile},'api','{"revision":null,"rules":[]}')`;
  await signup("b", "p1-project", null);
  await signup("f", "p1-project", "p1-program", "partner");
  await expect(signup("foreign", "p3-project", null)).rejects.toMatchObject({ code: "23503" });
  await expect(signup("different", "p1-project", "second")).rejects.toMatchObject({ code: "23503" });
  await expect(signup("implicit", "p1-project", null, "partner")).rejects.toMatchObject({ code: "23514" });
  await sql`INSERT INTO partner.link (id,project_id,product_slug,slug,code_id,destination) VALUES
    ('a','p1-project','Old','Alice','code','https://shop.test/first'),
    ('b','p1-project','Older','ALICE','code','https://shop.test/second')`;
  expect(await sql`SELECT destination FROM partner.link WHERE product_slug='Old' AND normalized_slug='alice'`)
    .toMatchObject([{ destination: "https://shop.test/first" }]);
  await expect(sql`INSERT INTO partner.link (id,project_id,product_slug,slug,code_id,destination)
    VALUES ('c','p1-project','Old','aLiCe','code','https://shop.test/wrong')`).rejects.toMatchObject({ code: "23505" });
  const custom = (id: string, project: string) => sql`INSERT INTO partner.event
    (id,project_id,definition_id,mode,profile,transport,rule_snapshot)
    VALUES (${id},${project},'extra-id','classic','partner','web','{"revision":null,"rules":[]}')`;
  await custom("allowed", "p1-project");
  await expect(custom("forbidden", "p3-project")).rejects.toMatchObject({ code: "23514" });
  await sql.begin(async (tx) => {
    await tx`INSERT INTO partner.event (id,project_id,definition_id,business_key,mode,profile,transport,metadata,rule_snapshot)
      VALUES ('web','p1-project','purchase-id','order-web','classic','partner','web',
        '{"schemaVersion":1,"orderId":"order-web","source":"api"}','{"revision":null,"rules":[]}'),
        ('api','p1-project','purchase-id','order-api','classic','partner','api',
        '{"schemaVersion":1,"orderId":"order-api","source":"api","orderAmount":10}',
        '{"revision":null,"rules":[]}')`;
    await tx`INSERT INTO partner.purchase (id,project_id,event_id,source_namespace_id,resource_type,external_resource_id,mode)
      VALUES ('web-root','p1-project','web','p1-namespace','order','order-web','classic'),
             ('api-root','p1-project','api','p1-namespace','order','order-api','classic')`;
  });
  expect(await sql`SELECT transport,metadata->>'source' AS source,participant_id FROM partner.event
    WHERE id IN ('api','web') ORDER BY id`).toMatchObject([
    { transport: "api", source: "api", participant_id: null },
    { transport: "web", source: "api", participant_id: null },
  ]);
  await expect(sql`INSERT INTO partner.first_claim (project_id,buyer_id,event_id) VALUES ('p1-project','p1-referee','web')`)
    .rejects.toMatchObject({ code: "23503" });
  await expect(sql`INSERT INTO partner.event (id,project_id,definition_id,business_key,mode,profile,transport,metadata,outcome)
    VALUES ('bad','p1-project','purchase-id','bad','frozen','partner','web','{"orderId":"bad"}','processed')`)
    .rejects.toMatchObject({ code: "23514" });
  await sql`INSERT INTO partner.event (id,project_id,definition_id,mode,profile,transport,outcome,status)
    VALUES ('old','p1-project','signup-id','classic','unknown','unknown','unknown','processed')`;
  await expect(sql`UPDATE partner.event SET outcome='processed' WHERE id='old'`).rejects.toMatchObject({ code: "23514" });
  await sql`INSERT INTO partner.event (id,project_id,definition_id,mode,profile,transport,outcome,status)
    VALUES ('legacy','p1-project','signup-id','classic','partner','api','unknown','processed')`;
  await expect(sql`UPDATE partner.event SET outcome='processed' WHERE id='legacy'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`UPDATE partner.event SET business_key='other',outcome='processed' WHERE id='web'`)
    .rejects.toMatchObject({ code: "23514" });
  await sql`UPDATE partner.event SET outcome='processed' WHERE id='web'`;
  expect(await sql`SELECT invoice FROM partner.event WHERE id='web'`).toEqual([{ invoice: false }]);
  await expect(sql`UPDATE partner.event SET status='failed' WHERE id='web'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`UPDATE partner.event SET outcome='pending' WHERE id='web'`).rejects.toMatchObject({ code: "23514" });
  const transition = (actor: string, revision: number) => sql`INSERT INTO partner.event_status_history
    (project_id,event_id,revision,actor_id,from_status,to_status,reason)
    VALUES ('p1-project','web',${revision},${actor},'pending','failed','reviewed')`;
  await expect(transition("missing", 1)).rejects.toMatchObject({ code: "23503" });
  await transition("owner-a-user", 1);
  await expect(transition("owner-a-user", 2)).rejects.toMatchObject({ code: "23514" });
  await expect(sql`UPDATE partner.event_status_history SET reason='rewritten' WHERE event_id='web'`)
    .rejects.toMatchObject({ code: "23514" });
  await expect(sql`DELETE FROM partner.event_status_history WHERE event_id='web'`).rejects.toMatchObject({ code: "23514" });
  expect(await sql`SELECT status,outcome FROM partner.event WHERE id='web'`)
    .toMatchObject([{ status: "failed", outcome: "processed" }]);
  await sql`UPDATE partner.program SET name='Renamed',revision=revision+1 WHERE id='p1-program'`;
  expect(await sql`SELECT config->'widgetConfig' AS widget FROM partner.program WHERE id='p1-program'`)
    .toMatchObject([{ widget: { theme: "dark", triggerIcon: "zap", "--primary": "#123456", "--primary-foreground": "#eee",
      "--secondary": "blue", "--secondary-foreground": "red", "--muted": "#aaa", "--muted-foreground": "#111",
      shareMessage: "Чай", enabledPlatforms: ["telegram"], customExtension: true } }]);
});

it("only the exact paid buyer and first-only snapshot can establish a first claim", async () => {
  const sql = await fixture("firstclaim");
  await sql`INSERT INTO partner.referral (id,project_id,program_id,referrer_id,external_id,code_id,applied_code)
    VALUES ('ref','p1-project','second','p1-referrer','p1-external-referee','frozen-code','frozen')`;
  const metadata = {
    schemaVersion: 2, source: "api", orderId: "order", orderAmountMinor: 900, currency: "USD",
    referralSnapshot: {
      schemaVersion: 1, calculationVersion: 1, firstPaidOnly: true, acceptedAt: "2025-01-01T00:00:00Z",
      offerVersion: "a".repeat(64), buyerDiscount: { kind: "fixed", amountMinor: 100, minPurchaseAmountMinor: null },
      attribution: { productId: "p1-project", programId: "second", codeId: "frozen-code", codeValue: "frozen", referrerParticipantId: "p1-referrer" },
      commission: { basis: null, rules: [] },
      pricing: { currency: "USD", planCode: "base", priceVersion: "one", baseAmountMinor: 1000,
        discountAmountMinor: 100, payableAmountMinor: 900, buyerDiscountApplicable: true, buyerDiscountReason: null },
    },
  };
  const settle = (buyer: string, paid: number, claim: boolean) => sql.begin(async (tx) => {
    await tx`INSERT INTO partner.event (id,project_id,program_id,participant_id,referral_id,code_id,definition_id,
      mode,profile,transport,metadata,occurred_at,business_key,outcome)
      VALUES ('paid','p1-project','second','p1-referee','ref','frozen-code','purchase-id','frozen','partner','api',
        ${JSON.stringify(metadata)}::text::jsonb,now(),'order','processed')`;
    await tx`INSERT INTO partner.purchase (id,project_id,event_id,program_id,buyer_id,mode,source_namespace_id,
      resource_type,external_resource_id,paid_minor,currency,first_paid_only)
      VALUES ('root','p1-project','paid','second','p1-referee','frozen','p1-namespace','order','order',${paid},'USD',true)`;
    if (claim) await tx`INSERT INTO partner.first_claim (project_id,buyer_id,event_id)
      VALUES ('p1-project',${buyer},'paid')`;
  });
  await expect(settle("p1-referrer", 900, true)).rejects.toMatchObject({ code: "23503" });
  await expect(settle("p1-referee", 100, true)).rejects.toMatchObject({ code: "23514" });
  await expect(settle("p1-referee", 900, false)).rejects.toMatchObject({ code: "23514" });
  const withRules = { ...metadata.referralSnapshot.commission, basis: "base_amount", rules: [{ ruleId: "cash" }] };
  await expect(sql.begin(async (tx) => {
    await tx`INSERT INTO partner.event (id,project_id,program_id,participant_id,referral_id,code_id,definition_id,
      mode,profile,transport,metadata,occurred_at,business_key,outcome)
      VALUES ('partial','p1-project','second','p1-referee','ref','frozen-code','purchase-id','frozen','partner','api',
        jsonb_set(${JSON.stringify(metadata)}::text::jsonb,'{referralSnapshot,commission}',${JSON.stringify(withRules)}::text::jsonb),
        now(),'order','processed')`;
    await tx`INSERT INTO partner.purchase (id,project_id,event_id,program_id,buyer_id,mode,source_namespace_id,
      resource_type,external_resource_id,paid_minor,currency,first_paid_only)
      VALUES ('partial','p1-project','partial','second','p1-referee','frozen','p1-namespace','order','order',900,'USD',true)`;
    await tx`INSERT INTO partner.first_claim (project_id,buyer_id,event_id) VALUES ('p1-project','p1-referee','partial')`;
  })).rejects.toMatchObject({ code: "23514" });
  await settle("p1-referee", 900, true);
  await expect(sql`UPDATE partner.purchase SET paid_minor=1000 WHERE id='root'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`DELETE FROM partner.first_claim WHERE buyer_id='p1-referee'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`UPDATE partner.event SET metadata='{}' WHERE id='paid'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`INSERT INTO partner.event_status_history (project_id,event_id,revision,actor_id,from_status,to_status,reason)
    VALUES ('p1-project','paid',1,'owner-a-user','pending','failed','review')`).rejects.toMatchObject({ code: "23514" });
  await sql`INSERT INTO partner.commission (id,project_id,program_id,participant_id,type,initial_status,amount_minor,currency)
    VALUES ('old','p1-project','p1-program','p1-referrer','gift_card','disbursed',-125,'EUR')`;
  await expect(sql`INSERT INTO partner.commission (id,project_id,program_id,participant_id,type,initial_status)
    VALUES ('other','p1-project','p1-program','p3-referrer','discount','approved')`).rejects.toMatchObject({ code: "23503" });
  await expect(sql`INSERT INTO partner.commission (id,project_id,program_id,participant_id,event_id,type,initial_status)
    VALUES ('other','p1-project','p1-program','p1-referrer','paid','cash','approved')`).rejects.toMatchObject({ code: "23503" });
  await expect(sql`UPDATE partner.commission SET amount_minor=125 WHERE id='old'`).rejects.toMatchObject({ code: "23514" });
  expect(await sql`SELECT amount_minor::text AS amount FROM partner.commission WHERE id='old'`).toMatchObject([{ amount: "-125" }]);
});

it("rejectCrossScopeAndTamper: exact owners and terms survive a concurrent join and rekey", async () => {
  const sql = await fixture("ownership");
  await expect(sql`INSERT INTO partner.owner (project_id,user_id,participant_id,verified_by,evidence)
    VALUES ('p1-project','owner-a-user','p3-referrer','admin-a-user','verified')`)
    .rejects.toMatchObject({ code: "23503" });
  await sql`INSERT INTO partner.owner (project_id,user_id,participant_id,verified_by,evidence)
    VALUES ('p1-project','owner-a-user','p1-referrer','admin-a-user','verified')`;
  await sql`INSERT INTO partner.terms (id,project_id,program_id,mode,version,body,effective_rules,economics,fingerprint,published_by)
    VALUES ('t','p1-project','p1-program','classic',1,repeat('a',200),'[]','{}','digest','owner-a-user')`;
  const accept = (client: postgres.Sql, id: string, user: string, participant: string, program = "p1-program") => client`
    INSERT INTO partner.acceptance (id,project_id,program_id,user_id,participant_id,terms_id)
    VALUES (${id},'p1-project',${program},${user},${participant},'t')`;
  await expect(accept(sql, "other", "member-a-user", "p1-referrer")).rejects.toMatchObject({ code: "23503" });
  await expect(accept(sql, "other", "owner-a-user", "p1-referee")).rejects.toMatchObject({ code: "23503" });
  await expect(accept(sql, "other", "owner-a-user", "p1-referrer", "second")).rejects.toMatchObject({ code: "23503" });
  const results = await Promise.allSettled([sql, cluster.connect("ownership")].map((client, i) =>
    accept(client, `accept-${i}`, "owner-a-user", "p1-referrer")));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "23505" } });
  await expect(sql`UPDATE partner.terms SET body=repeat('z',200) WHERE id='t'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`UPDATE partner.owner SET verified_by='owner-b-user' WHERE participant_id='p1-referrer'`)
    .rejects.toMatchObject({ code: "23514" });
  await expect(sql`UPDATE partner.acceptance SET project_id='p3-project' WHERE terms_id='t'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`DELETE FROM partner.acceptance WHERE terms_id='t'`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`DELETE FROM public."user" WHERE id='admin-a-user'`).rejects.toMatchObject({ code: "23503" });
  await sql`INSERT INTO public.participant_rekey (id,project_id,participant_id,kind,previous_external_id,new_external_id,principal)
    VALUES ('rename','p1-project','p1-referrer','individual','p1-external-referrer','renamed','user:owner-a-user')`;
  await sql`UPDATE public.participant SET external_id='renamed' WHERE id='p1-referrer'`;
  expect(await sql`SELECT p.external_id FROM partner.acceptance a JOIN public.participant p
    ON (a.project_id,a.participant_id)=(p.project_id,p.id) WHERE a.user_id='owner-a-user'`)
    .toMatchObject([{ external_id: "renamed" }]);
  await expect(sql`INSERT INTO partner.identity (project_id,participant_id,kind,origin,external_id,user_id)
    VALUES ('p1-project','p1-referee','individual','console','p1-external-referee','owner-a-user')`)
    .rejects.toMatchObject({ code: "23503" });
  await sql`INSERT INTO partner.identity (project_id,participant_id,kind,origin,external_id,user_id)
    VALUES ('p1-project','p1-referrer','individual','console','renamed','owner-a-user')`;
  await expect(sql`INSERT INTO public.participant_rekey (id,project_id,participant_id,kind,previous_external_id,new_external_id,principal)
    VALUES ('rewrite','p1-project','p1-referrer','individual','renamed','other','user:owner-a-user')`)
    .rejects.toMatchObject({ code: "23514" });
  await expect(sql`INSERT INTO partner.referral (id,project_id,program_id,referrer_id,external_id,code_id,applied_code)
    VALUES ('bad','p1-project',NULL,'p1-referrer','buyer','code','classic')`).rejects.toMatchObject({ code: "23514" });
  await expect(sql`INSERT INTO partner.referral (id,project_id,program_id,referrer_id,external_id,code_id,applied_code)
    VALUES ('bad','p1-project','p1-program','p1-referee','buyer','code','classic')`).rejects.toMatchObject({ code: "23503" });
  await expect(sql`INSERT INTO partner.code (id,project_id,program_id,participant_id,code)
    VALUES ('wrong','p1-project','third','p1-referrer','wrong')`).rejects.toMatchObject({ code: "23503" });
});
