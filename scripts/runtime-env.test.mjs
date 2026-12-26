import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entry = new URL("../packages/utils/src/runtime-env.ts", import.meta.url);
for (const mode of ["development", "production"]) {
  test(`${mode}: ignore telemetry overrides before any application import`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "runtime-env-"));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    writeFileSync(join(cwd, ".env"), "REFREF_TEST_LOCAL=dev-only\nBETTER_AUTH_TELEMETRY_ID=rejected\n");
    const probe = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
      import ${JSON.stringify(entry.href)};
      process.stdout.write(JSON.stringify(process.env));
    `], {
      cwd,
      env: {
        NODE_ENV: mode,
        BETTER_AUTH_TELEMETRY: "true",
        BETTER_AUTH_TELEMETRY_ENDPOINT: "https://invalid.example/collect",
        BETTER_AUTH_TELEMETRY_DEBUG: "true",
        TURBO_TOKEN: "rejected",
        TURBO_TELEMETRY_DISABLED: "0",
        NEXT_TELEMETRY_DISABLED: "0",
        HTTPS_PROXY: "http://proxy.example.test",
        BETTER_AUTH_SECRET: "in-memory-canary",
      },
      encoding: "utf8",
    });
    assert.equal(probe.status, 0, probe.stderr);
    const env = JSON.parse(probe.stdout);
    assert.equal(env.REFREF_TEST_LOCAL, mode === "development" ? "dev-only" : undefined);
    assert.equal(env.BETTER_AUTH_SECRET, "in-memory-canary");
    assert.equal(env.BETTER_AUTH_TELEMETRY, "false");
    assert.equal(env.BETTER_AUTH_TELEMETRY_DEBUG, undefined);
    assert.equal(env.BETTER_AUTH_TELEMETRY_ID, undefined);
    assert.equal(env.BETTER_AUTH_TELEMETRY_ENDPOINT, undefined);
    assert.equal(env.TURBO_TOKEN, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.NEXT_TELEMETRY_DISABLED, "1");
    assert.equal(env.TURBO_TELEMETRY_DISABLED, "1");
  });
}
