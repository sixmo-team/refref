import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { exportInputs } from "./transfer-inputs.mjs";

test("isolated runner: minimal B/F/U export validates without .git, rejects modified source before a DB read", t => {
  const tmp = mkdtempSync(join(tmpdir(), "refref-transfer-"));
  const runner = join(tmp, "repo");
  const dir = join(tmp, "inputs");
  t.after(() => {
    function writable(path) {
      chmodSync(path, 0o700);
      for (const item of readdirSync(path, { withFileTypes: true }))
        if (item.isDirectory()) writable(join(path, item.name));
    }
    writable(tmp);
    rmSync(tmp, { recursive: true, force: true });
  });
  for (const file of ["scripts/transfer-inputs.mjs", "packages/referral/src/transfer/preflight.ts"]) {
    const path = join(runner, file);
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(new URL(`../${file}`, import.meta.url), path);
  }
  const verify = () => spawnSync(process.execPath, ["--experimental-strip-types", "scripts/transfer-inputs.mjs", "--verify"], {
    cwd: runner, env: { HOME: tmp, PATH: "/usr/bin:/bin" }, encoding: "utf8",
  });
  assert.notEqual(verify().status, 0);
  assert.deepEqual(exportInputs(dir).map(ref => ref.sha.slice(0, 7)), ["81af934", "3c7a0d0", "3ea17bf"]);
  assert.throws(() => exportInputs(dir), { code: "EEXIST" });
  const clean = verify();
  assert.equal(clean.status, 0, clean.stderr);
  const path = join(dir, "F/packages/coredb/src/schema.ts");
  chmodSync(path, 0o600);
  writeFileSync(path, "altered");
  assert.notEqual(verify().status, 0);
});
