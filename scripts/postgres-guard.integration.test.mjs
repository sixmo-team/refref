import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixture } from "./private-db-fixture.mjs";

const guard = fileURLToPath(new URL("../infra/postgres-guard.sh", import.meta.url));

for (const mode of ["slow init", "measurement error", "normal stop"]) {
  test(`PostgreSQL disk guard: ${mode}`, (t) => {
    const { run, dir, env, cleanup } = fixture(t, "postgres");
    const slow = mode === "slow init";
    const neighbor = slow && fixture(t, "test").compose().start();
    const sql = join(dir, "slow.sql");
    writeFileSync(sql, "SELECT pg_sleep(60);\n", { mode: 0o644 });
    const id = run([
      "run", "-d", "--pull=never", "--network", "none", "--user", "postgres",
      "--memory", "256m", "--memory-swap", "256m", "--cpus", "0.5", "--pids-limit", "64",
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
      "--log-driver", "local", "--log-opt", "max-size=1m", "--log-opt", "max-file=2",
      "--tmpfs", "/var/lib/postgresql/data:rw,size=160m,uid=70,gid=70,mode=0700",
      "--tmpfs", "/var/run/postgresql:rw,size=4m,uid=70,gid=70", "--tmpfs", "/tmp:rw,size=8m",
      "-v", `${guard}:/guard:ro`, "-v", `${dir}/refref_admin:/admin:ro`,
      ...(slow ? ["-v", `${sql}:/docker-entrypoint-initdb.d/slow.sql:ro`] : []),
      "-e", "POSTGRES_PASSWORD_FILE=/admin", "-e", "REFREF_MIN_FREE_KIB=1",
      ...(slow ? ["-e", "REFREF_DATA_MAX_KIB=1"] : []),
      "--health-cmd", "pg_isready -U postgres", "--health-interval", "1s",
      "--health-timeout", "1s", "--health-retries", "30", "--entrypoint", "/bin/sh",
      `postgres:16-alpine@sha256:${env.REFREF_POSTGRES_SHA256}`, "/guard", "postgres",
      "-c", "shared_buffers=16MB", "-c", "max_connections=10",
    ]);
    assert.match(id, /^[a-f0-9]{64}$/);
    cleanup.push(() => run(["rm", "-fv", id]));
    if (!slow) {
      run(["exec", id, "sh", "-ec", 'until pg_isready -h 127.0.0.1 -U postgres; do sleep 1; done']);
      if (mode === "normal stop") run(["stop", "-t", "25", id]);
      else run(["exec", id, "sh", "-ec", 'mkdir -m 000 "$PGDATA/unreadable"']);
    }
    assert.equal(run(["wait", id]), mode === "normal stop" ? "0" : "78");
    const state = JSON.parse(run(["inspect", "--format", "{{json .State}}", id]));
    assert.equal(state.Running, false);
    if (slow) {
      assert.ok(state.Health.Log.some((entry) => entry.ExitCode === 0), "temporary server was never reachable");
      assert.equal(run(["inspect", "--format", "{{.State.Health.Status}}", neighbor]), "healthy");
      run(["exec", neighbor, "pg_isready", "-h", "127.0.0.1", "-U", "refref_test_admin", "-d", "refref_test"]);
    }
  });
}
