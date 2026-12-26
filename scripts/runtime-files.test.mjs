import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cleanDeployment } from "./runtime-files.mjs";

test("private deployment retains the server and dependencies, never exposes demo setup, source or seed", t => {
  const dir = mkdtempSync(join(tmpdir(), "runtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dependency = "node_modules/.pnpm/@refref+referral/node_modules/@refref/referral";
  for (const path of ["dist", "src", "scripts", "test", `${dependency}/dist`, `${dependency}/test`, "node_modules/@refref"]) {
    mkdirSync(join(dir, path), { recursive: true });
  }
  const include = ["dist/app.js", "dist/env.js", "dist/index.js", "scripts/bootstrap.mjs", "scripts/listeners.mjs",
    "scripts/private-env.mjs", "scripts/private.mjs", "scripts/public-profile.mjs", `${dependency}/dist/index.js`];
  const remove = ["dist/index.js.map", "scripts/demo-setup.ts", "test/login.ts", "src/app.ts", `${dependency}/dist/seed.js`,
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
