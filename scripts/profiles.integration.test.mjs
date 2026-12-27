import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { promisify } from "node:util";
import { fixture } from "./private-db-fixture.mjs";

const secret = () => randomBytes(32).toString("hex");
test("demoTargetGuard: unapproved API target receives no request or key", async t => {
  const key = secret();
  let requests = 0;
  const sink = createServer((_req, reply) => { requests++; reply.end(); });
  await new Promise(resolve => sink.listen(0, "127.0.0.1", resolve));
  t.after(() => sink.close());
  const env = { REFREF_DEMO_API_KEY: key, REFREF_API_URL: `http://127.0.0.1:${sink.address().port}`, DEMO_CHECK_TIMEOUT_MS: "500" };
  await assert.rejects(promisify(execFile)(process.execPath, ["scripts/demo-check.mjs"], { env, timeout: 5000 }), error =>
    error.code === 1 && /unexpected origin/.test(error.stderr) && !(error.stdout + error.stderr).includes(key));
  assert.equal(requests, 0);
});

// Only the dedicated test engine. No host ports, project names, credentials or
// data volumes from a regular demo. Cleanup targets this invocation alone.
test("demoTargetGuard: direct service selection, foreign database, email and key do not overwrite the seed", { timeout: 480_000 }, t => {
  const { dir, env, run, docker, cleanup } = fixture(t);
  for (const name of ["DEMO", "DEMO_WEB"]) {
    const key = `REFREF_${name}_SHA256`;
    assert.match(process.env[key] ?? "", /^[a-f0-9]{64}$/);
    env[key] = process.env[key];
  }
  env.REFREF_DEMO_ID = randomUUID();
  for (const name of ["ADMIN", "DB", "MIGRATOR", "PASSWORD", "AUTH_SECRET", "API_KEY", "CLIENT_SECRET"]) env[`REFREF_DEMO_${name}`] = secret();
  env.REFREF_DEMO_MAIL_FILE = `${dir}/unused-mail.json`;
  writeFileSync(env.REFREF_DEMO_MAIL_FILE, '{"provider":"off"}', { flag: "wx", mode: 0o600 });
  const prefix = ["compose", "--env-file", "/dev/null", "-p", `demo-${randomUUID()}`, "-f", "docker-compose.yml"];
  const demo = [...prefix, "--profile", "demo"];
  cleanup.push(() => run([...demo, "down", "--volumes", "--timeout", "10"]));
  run([...demo, "up", "--pull", "never", "--no-build", "-d", "--wait", "postgres"]);
  const once = ["run", "--rm", "--no-deps", "--pull", "never", "-T"];
  run([...demo, ...once, "migrate"]);
  const sql = text => run([...demo, "exec", "-T", "postgres", "sh", "-ec",
    'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -w -v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"'], text);
  const state = () => sql(String.raw`SELECT format($q$SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'|' ORDER BY to_jsonb(t)::text),'')) FROM %I.%I t;$q$,schemaname,tablename)
    FROM pg_tables WHERE schemaname IN ('public','partner','refref_guard') ORDER BY 1 \gexec`);
  const refuse = (name, value, reason) => {
    const before = state();
    const result = docker([...prefix, ...once, "-e", `${name}=${value}`, "demo-setup"]);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(reason) && !(result.stdout + result.stderr).includes(value));
    assert.equal(state(), before);
  };
  refuse("DATABASE_URL", "postgres://forbidden/production", "Invalid isolated demo configuration");
  refuse("REFREF_DEMO_ID", randomUUID(), "Demo setup failed");
  assert.equal(sql('SELECT count(*) FROM public."user";'), "0");
  run([...demo, ...once, "demo-setup"]);
  assert.equal(sql('SELECT count(*) FROM public."user" WHERE email_verified;'), "1");
  // Sign-in can legitimately change timestamps and sessions, not identity or credentials.
  const credentials = () => sql(`SELECT md5(jsonb_build_array(
    (SELECT jsonb_agg(ROW(id,email_verified) ORDER BY id) FROM public."user"),
    (SELECT jsonb_agg(ROW(id,password) ORDER BY id) FROM public.account),
    (SELECT jsonb_agg(ROW(id,key) ORDER BY id) FROM public.apikey),
    (SELECT jsonb_agg(ROW(project_id,client_id,client_secret) ORDER BY project_id) FROM public.project_secret),
    (SELECT jsonb_agg(to_jsonb(o)) FROM refref_guard.demo_owner o))::text)`);
  const original = credentials();
  run([...demo, ...once, "demo-setup"]);
  assert.equal(credentials(), original);
  refuse("REFREF_SEED_API_KEY", secret(), "Demo setup failed");
  sql('UPDATE public."user" SET email_verified=false;');
  refuse("REFREF_DEMO_EMAIL", "other@refref.invalid", "Demo setup failed");
  refuse("REFREF_DEMO_ID", env.REFREF_DEMO_ID, "Demo setup failed");
});
