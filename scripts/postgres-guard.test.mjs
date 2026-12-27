import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertIndexDefinitions } from "../packages/coredb/scripts/migrate.mjs";

test("catalog drift refuses missing or disabled indexes and changed constraints, ordering or predicates", () => {
  const ddl = [`CREATE UNIQUE INDEX "ext" ON "participant" USING btree ("project_id","external_id") WHERE "participant"."external_id" IS NOT NULL;`,
    `CREATE INDEX "sub" ON "event" USING btree (("facts"->'purchase'->>'Id')) WHERE "event"."type" = 'sign.up';`,
    `CREATE INDEX "order_idx" ON "event" USING btree ("at" DESC NULLS FIRST, "id" DESC NULLS LAST);`];
  const catalog = [
    "CREATE INDEX order_idx ON public.event USING btree (at DESC, id DESC NULLS LAST)",
    "CREATE INDEX sub ON public.event USING btree ((((facts -> 'purchase'::text) ->> 'Id'::text))) WHERE (type = 'sign.up'::text)",
    "CREATE UNIQUE INDEX ext ON public.participant USING btree (project_id, external_id) WHERE (external_id IS NOT NULL)",
  ].map(definition => ({ definition, valid: true }));
  assertIndexDefinitions(ddl, catalog);
  for (const [from, to] of [["UNIQUE ", ""], ["DESC NULLS LAST", "DESC"], ["NOT NULL", "NULL"],
    ["'Id'", "'id'"], ["sign.up", "sign up"], ["project_id, ", ""], ["project_id", '"project id"']]) {
    const altered = catalog.map(row => ({ ...row, definition: row.definition.replace(from, to) }));
    assert.throws(() => assertIndexDefinitions(ddl, altered), /lineage/);
  }
  assert.throws(() => assertIndexDefinitions(ddl, catalog.slice(1)), /lineage/);
  catalog[0].valid = false;
  assert.throws(() => assertIndexDefinitions(ddl, catalog), /lineage/);
});

test("PG16 deparses qualified partner predicates without changing their schema or string literals", () => {
  const ddl = [`CREATE UNIQUE INDEX "active" ON "partner"."reservation" USING btree ("buyer_id") WHERE "partner"."reservation"."phase" <> 'released' AND "partner"."reservation"."id" <> '"reservation".';`];
  const index = `CREATE UNIQUE INDEX active ON partner.reservation USING btree (buyer_id) WHERE ((phase <> 'released'::text) AND (id <> '"reservation".'::text))`;
  const check = definition => assertIndexDefinitions(ddl, [{definition, valid: true}]);
  check(index);
  assert.throws(() => check(index.replace('partner.', 'public.')), /lineage/);
  assert.throws(() => check(index.replace('"reservation".', '')), /lineage/);
  assert.throws(() => check(index.replace('released', 'reserved')), /lineage/);
});

const guard = fileURLToPath(new URL("../infra/postgres-guard.sh", import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "refref-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const check = (maximum, minimum, command = "--check") => spawnSync("/bin/sh", [guard, command], {
    env: {
      PATH: `${root}:/usr/bin:/bin`, PGDATA: root,
      REFREF_DATA_MAX_KIB: maximum, REFREF_MIN_FREE_KIB: minimum,
    }, encoding: "utf8", timeout: 2000,
  }).status;
  const measure = (tool, body) => writeFileSync(join(root, tool), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return { root, check, measure };
}

test("the guard uses real filesystem usage and independently enforces free space", (t) => {
  const { root, check } = fixture(t);
  assert.equal(check(1024, 1), 0);
  writeFileSync(join(root, "data"), Buffer.alloc(16384, 1));
  assert.equal(check(1, 1), 78);
  assert.equal(check(1024, Number.MAX_SAFE_INTEGER), 78);
});

test("both exact defaults are inclusive; crossing either by one KiB fails closed", (t) => {
  const { check, measure } = fixture(t);
  measure("stat", "echo '2097152 4096'");
  measure("du", "echo '1048576 data'");
  assert.equal(check(), 0);
  measure("stat", "echo '8388607 1024'");
  assert.equal(check(), 78);
  measure("stat", "echo '8388608 1024'");
  measure("du", "echo '1048577 data'");
  assert.equal(check(), 78);
});

test("invalid limits, failed measurements, overflow and corrupt fields never authorize start", (t) => {
  const { check, measure } = fixture(t);
  for (const bad of ["", "0", "-1", "+1", "1.5", "1e3", " 1", "9".repeat(25)]) {
    assert.equal(check(bad, 1), 64);
    assert.equal(check(1024, bad), 64);
  }
  for (const body of ["exit 1", "echo bad", "echo '-1 4096'", "echo '8 0'", "echo '8 INVALID'", "echo '4611686018427387905 4096'"]) {
    measure("stat", body);
    assert.equal(check(1024, 1), 78, body);
  }
  measure("stat", "echo '1024 4096'");
  for (const body of ["exit 1", "echo '0 data'; exit 1", "echo '-1 data'", "echo 'NaN data'", "echo '99999999999999999999 data'"]) {
    measure("du", body);
    assert.equal(check(1024, 1), 78, body);
  }
});

test("a partial init cannot start PostgreSQL even with enough headroom", (t) => {
  const { root, check } = fixture(t);
  writeFileSync(join(root, "PG_VERSION"), "16\n");
  assert.equal(check(1024, 1, "postgres"), 78);
});

test("private migration rejects ambiguous destinations before loading a database driver", async () => {
  const { migratePrivate } = await import("../packages/coredb/scripts/migrate.mjs");
  const url = `postgres://refref_migrator:${"a".repeat(64)}@database:5432/refref`;
  for (const bad of [undefined, url + "?host=other", url + "#", url + "?", url + "\n",
    url.replace("database", "DATABASE"), url.replace("database", "database,other"),
    url.replace("5432", "5433"), url.replace("refref_migrator", "refref_app"),
    url.replace("/refref", "/else/../refref"), url.replace("@database", "%40@database")]) {
    await assert.rejects(migratePrivate(bad), /private migration target/);
  }
});

test("an ordered journal may be a prefix only before migration", async () => {
  const { assertJournal } = await import("../packages/coredb/scripts/migrate.mjs");
  const files = [{ hash: "first", folderMillis: 10 }, { hash: "second", folderMillis: 11 }];
  const a = { hash: "first", created_at: "10" };
  const b = { hash: "second", created_at: "11" };
  assertJournal(files, [a], false);
  assertJournal(files, [a, b], true);
  assert.throws(() => assertJournal(files, [a], true), /lineage/);
  for (const rows of [[b, a], [a, a], [a, b, b], [{ ...a, hash: "foreign" }], [{ ...a, created_at: "11" }]]) {
    assert.throws(() => assertJournal(files, rows, false), /lineage/);
  }
  assert.throws(() => assertJournal([], [], false), /lineage/);
  assert.throws(() => assertJournal(files.toReversed(), [], false), /lineage/);
});
