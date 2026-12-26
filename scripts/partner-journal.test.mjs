import assert from "node:assert/strict";
import { test } from "node:test";
import * as runner from "../packages/coredb/scripts/migrate.mjs";

const tags = ["0000_partner", "0001_partner_guards", "0002_console_admission"];
const entries = tags.map((tag, idx) => ({ tag, idx, version: "7", when: idx + 1, breakpoints: true }));
const journal = { version: "7", dialect: "postgresql", entries };

test("partner registration requires both custom steps, in order, before migration", () => {
  for (const [i, tag] of tags.entries()) {
    const missing = entries.filter(entry => entry.idx !== i);
    assert.throws(() => runner.assertRegistration("partner-drizzle", { ...journal, entries: missing }), new RegExp(tag));
  }
  for (const change of [{ idx: 2 }, { when: 1 }, { when: "2" }, { version: "6" }, { breakpoints: false }, { tag: "../0001_guards" }]) {
    assert.throws(() => runner.assertRegistration("partner-drizzle", {
      ...journal, entries: [entries[0], { ...entries[1], ...change }, entries[2]],
    }), /0001_partner_guards/);
  }
  for (const malformed of [null, {}, { ...journal, dialect: "sqlite" }, { ...journal, entries: [...entries, entries[2]] }]) {
    assert.throws(() => runner.assertRegistration("partner-drizzle", malformed), /partner-drizzle/);
  }
  runner.assertRegistration("partner-drizzle", journal);
});

test("only run clones and unpublished template builds on the isolated runner are migration targets", () => {
  const base = `postgres://refref_test:${"a".repeat(64)}@127.0.0.1:5432/refref_test`;
  const run = `refref_test_run_${"1".repeat(20)}_fresh`;
  const template = `refref_test_template_${"2".repeat(20)}`;
  assert.equal(runner.testMigrationUrl(base, run), `${base}_run_${"1".repeat(20)}_fresh`);
  assert.equal(runner.testMigrationUrl(base, `${template}_123456abcdef`), `${base}_template_${"2".repeat(20)}_123456abcdef`);
  for (const name of ["refref_test", "refref_test_run_fake", template, `${run}?host=other`, `${run}/x`, `${run}${"x".repeat(64)}`]) {
    assert.throws(() => runner.testMigrationUrl(base, name), /target/);
  }
  for (const url of [base + "?", base.replace("127.0.0.1", "localhost"), base.replace("5432", "5433"), base.replace("refref_test:", "refref_admin:")]) {
    assert.throws(() => runner.testMigrationUrl(url, run), /target/);
  }
});

const step = (hash, folderMillis, ...sql) => ({ hash, folderMillis, sql });
const chains = [
  { tables: {}, files: [step("base", 1, 'CREATE TABLE "project" ("id" text);'), step("guards", 2,
    "CREATE TRIGGER project_guard BEFORE UPDATE ON project FOR EACH ROW EXECUTE FUNCTION guard();")] },
  { tables: {}, files: [step("extension", 1, 'CREATE TABLE "partner"."code" ("id" text);',
    'CREATE INDEX "by_code" ON "partner"."code" USING btree ("id");'), step("partner guards", 2,
    "CREATE TRIGGER reserve AFTER INSERT ON public.project FOR EACH ROW EXECUTE FUNCTION partner.guard();",
    "CREATE TRIGGER retain BEFORE DELETE ON partner.code FOR EACH ROW EXECUTE FUNCTION partner.guard();"), step("admission", 3)] },
];
const native = [{ hash: "base", created_at: "1" }, { hash: "guards", created_at: "2" }];
const partner = [{ hash: "extension", created_at: "1" }, { hash: "partner guards", created_at: "2" }, { hash: "admission", created_at: "3" }];
const empty = { drizzle: false, partner: false, gist: false, exclusion: false, objects: [], indexes: [] };
const upstream = { ...empty, drizzle: true, gist: true, exclusion: true,
  objects: ["r:public.project", "t:public.project:project_guard:public.guard:O:19:0:0"] };
const extension = { ...upstream, partner: true, objects: [...upstream.objects, "r:partner.code"],
  indexes: [{ definition: "CREATE INDEX by_code ON partner.code USING btree (id)", valid: true }] };
const full = { ...extension, objects: [...extension.objects,
  "t:public.project:reserve:partner.guard:O:5:0:0", "t:partner.code:retain:partner.guard:O:11:0:0"] };
const remaining = (u, p, catalog, complete = false) => runner.assertMigrationState(chains, [u, p], catalog, complete);

test("fresh, U-only and partner prefixes select only pending chains; a second run has none", () => {
  assert.deepEqual(remaining(null, null, empty), [0, 1]);
  assert.deepEqual(remaining(native.slice(0, 1), null, { ...empty, drizzle: true, objects: ["r:public.project"] }), [0, 1]);
  assert.deepEqual(remaining(native, null, upstream), [1]);
  assert.deepEqual(remaining(native, partner.slice(0, 1), extension), [1]);
  assert.deepEqual(remaining(native, partner.slice(0, 2), full), [1]);
  assert.deepEqual(remaining(native, partner, full, true), []);
  assert.throws(() => remaining(native, partner.slice(0, 2), full, true), /lineage/);
});

test("foreign, empty, swapped, truncated and tampered journals never authorize DDL", () => {
  for (const pair of [[null, partner], [native.slice(0, 1), partner], [partner, native], [[], null], [native, []],
    [native, partner.toReversed()], [native, [{ ...partner[0], hash: "other" }]], [[native[0], { ...native[1], hash: "other" }], partner]]) {
    assert.throws(() => remaining(...pair, full), /lineage/);
  }
  assert.throws(() => remaining(null, null, { ...empty, objects: ["r:public.org"] }), /lineage/);
  assert.throws(() => remaining(native, null, { ...upstream, partner: true }), /lineage/);
  assert.throws(() => remaining(native, null, { ...upstream, objects: [...upstream.objects, full.objects[3]] }), /lineage/);
  assert.throws(() => remaining(native, partner.slice(0, 1), full), /lineage/);
});

test("an unchanged journal cannot mask a guard body replacement, missing foreign key or nullable column", () => {
  const withGuard = structuredClone(chains);
  withGuard[1].files[1].sql.push(`CREATE FUNCTION partner.guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN RETURN NEW; END;
$$;`);
  withGuard[1].tables = {
    "partner.code": {
      name: "code", columns: { id: { name: "id", type: "text", primaryKey: true, notNull: true } },
      foreignKeys: { code_owner_fk: {} }, compositePrimaryKeys: {}, uniqueConstraints: {}, checkConstraints: {},
    },
  };
  const catalog = { ...full, objects: [...full.objects,
    "c:partner.code:id:text:1", "p:partner.code:code_pkey", "f:partner.code:code_owner_fk",
    "fn:partner.guard:plpgsql:1:v:search_path=pg_catalog, pg_temp:\nBEGIN RETURN NEW; END;\n",
  ] };
  const check = objects => runner.assertMigrationState(withGuard, [native, partner], { ...catalog, objects }, true);
  assert.deepEqual(check(catalog.objects), []);
  for (const [from, to] of [["RETURN NEW", "RETURN OLD"], ["plpgsql:1", "plpgsql:0"], ["text:1", "text:0"]]) {
    assert.throws(() => check(catalog.objects.map(name => name.replace(from, to))), /lineage/);
  }
  assert.throws(() => check(catalog.objects.filter(name => !name.startsWith("f:"))), /lineage/);
});

test("disabled or redirected triggers on either schema, missing exclusion and wrong-schema indexes refuse replay", () => {
  for (const change of [
    ...[1, 3, 4].map(i => ({ objects: full.objects.with(i, full.objects[i].replace(":O:", ":D:")) })),
    { objects: full.objects.with(3, full.objects[3].replace("partner.guard", "public.guard")) },
    { objects: full.objects.slice(0, -1) }, { gist: false }, { exclusion: false }, { indexes: [] },
    { indexes: [{ definition: "CREATE INDEX by_code ON public.code USING btree (id)", valid: true }] },
  ]) assert.throws(() => remaining(native, partner, { ...full, ...change }), /lineage/);
});
