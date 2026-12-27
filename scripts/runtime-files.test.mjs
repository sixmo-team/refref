import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cleanDeployment } from "./runtime-files.mjs";

test("an API image without the declared direct or prefixed specification is incomplete", t => {
  const dir = mkdtempSync(join(tmpdir(), "runtime-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ["dist", "node_modules"]) mkdirSync(join(dir, sub));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@refref/api" }));
  for (const path of ["dist/app.js", "dist/env.js", "dist/index.js", "openapi.yaml"]) writeFileSync(join(dir, path), "");
  for (const path of ["partner-openapi.yaml", "classic-openapi.yaml"]) {
    assert.throws(() => cleanDeployment(dir, "api"), { code: "ENOENT" });
    writeFileSync(join(dir, path), path);
  }
  cleanDeployment(dir, "api");
  assert.equal(readFileSync(join(dir, "partner-openapi.yaml"), "utf8"), "partner-openapi.yaml");
});

test("private migration image requires both journals; the app receives neither chain", t => {
  const dir = mkdtempSync(join(tmpdir(), "runtime-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dependency = "node_modules/@refref/coredb";
  for (const prefix of ["", dependency]) {
    mkdirSync(join(dir, prefix, "scripts"), { recursive: true });
    writeFileSync(join(dir, prefix, "package.json"), JSON.stringify({ name: "@refref/coredb" }));
    writeFileSync(join(dir, prefix, "scripts/migrate.mjs"), "");
    for (const chain of ["drizzle", "partner-drizzle"]) {
      mkdirSync(join(dir, prefix, chain, "meta"), { recursive: true });
      writeFileSync(join(dir, prefix, chain, "meta/_journal.json"), "{}");
      writeFileSync(join(dir, prefix, chain, "0000_first.sql"), "select 1;");
    }
  }
  const partner = join(dir, "partner-drizzle/meta/_journal.json");
  rmSync(partner);
  assert.throws(() => cleanDeployment(dir, "coredb"), { code: "ENOENT" });
  writeFileSync(partner, "{}");
  cleanDeployment(dir, "coredb");
  for (const chain of ["drizzle", "partner-drizzle"]) {
    assert.equal(readFileSync(join(dir, chain, "0000_first.sql"), "utf8"), "select 1;");
    assert.equal(existsSync(join(dir, dependency, chain)), false);
  }
});

test("private deployment retains the server and dependencies, never exposes demo setup, source or seed", t => {
  const dir = mkdtempSync(join(tmpdir(), "runtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dependency = "node_modules/.pnpm/@refref+referral/node_modules/@refref/referral";
  for (const path of ["dist", "src", "scripts", "test", `${dependency}/dist/transfer`, `${dependency}/test`, "node_modules/@refref"]) {
    mkdirSync(join(dir, path), { recursive: true });
  }
  const include = ["dist/app.js", "dist/env.js", "dist/index.js", "scripts/bootstrap.mjs", "scripts/listeners.mjs",
    "scripts/private-env.mjs", "scripts/private.mjs", "scripts/public-profile.mjs", `${dependency}/dist/index.js`];
  const remove = ["dist/index.js.map", "scripts/demo-setup.ts", "test/login.ts", "src/app.ts", `${dependency}/dist/seed.js`, `${dependency}/dist/transfer/identities.js`,
    `${dependency}/dist/seed.d.ts`, `${dependency}/test/demo.ts`, "node_modules/.modules.yaml"];
  for (const path of [...include, ...remove]) writeFileSync(join(dir, path), "");
  const manifest = { name: "@refref/referral", exports: { ".": "./dist/index.js", "./seed": "./dist/seed.js" } };
  writeFileSync(join(dir, dependency, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@refref/core", scripts: { "demo:setup": "tsx" } }));
  symlinkSync(`../.pnpm/@refref+referral/node_modules/@refref/referral`, join(dir, "node_modules/@refref/referral"));
  cleanDeployment(dir, "core");
  for (const file of include) assert.ok(existsSync(join(dir, file)), file);
  for (const file of remove) assert.ok(!existsSync(join(dir, file)), file);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "node_modules/@refref/referral/package.json"))).exports, { ".": "./dist/index.js" });
  symlinkSync("/etc", join(dir, "dist/other"));
  assert.throws(() => cleanDeployment(dir, "core"), /escapes/);
});
