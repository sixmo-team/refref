import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { test } from "node:test";
import { fixture } from "./private-db-fixture.mjs";
import { withIsolation } from "./isolation.mjs";

test("offline Compose config: recipient network and CA never reach an ordinary installation", t => {
  const { dir, env, run, docker } = fixture(t, "config");
  const base = ["compose", "--env-file", "/dev/null", "-p", `isolation-${randomUUID()}`, "--profile", "private",
    "-f", "compose.private.yml", "-f", "docker-compose.mail.yml"];
  const testOnly = [...base, "-f", "compose.isolation.yml"];
  const config = ["config", "--format", "json"];
  Object.assign(env, { REFREF_MAIL_FILE: `${dir}/refref-mail.json` });
  const normal = JSON.parse(run([...base, ...config]));
  assert.equal(normal.networks.recipients, undefined);
  assert.equal(normal.services.backend.environment.NODE_EXTRA_CA_CERTS, undefined);
  assert.notEqual(docker([...testOnly, ...config]).status, 0);
  const lease = randomUUID();
  Object.assign(env, { REFREF_ISOLATION_DIR: dir, REFREF_ISOLATION_LEASE: lease });
  const stand = JSON.parse(run([...testOnly, ...config]));
  const net = stand.networks.recipients;
  assert.equal(net.internal, true);
  assert.equal(net.ipam.config[0].subnet, "192.0.2.0/24");
  assert.equal(net.labels["refref.isolation.lease"], lease);
  assert.equal(stand.secrets.refref_isolation_ca.file, `${dir}/ca.pem`);
  for (const [name, service] of Object.entries(stand.services)) {
    const backend = name === "backend";
    assert.equal(Object.hasOwn(service.networks ?? {}, "recipients"), backend);
    assert.equal(!!service.secrets?.some(secret => secret.source === "refref_isolation_ca"), backend);
    assert.equal(service.environment?.NODE_EXTRA_CA_CERTS, backend ? "/run/secrets/isolation-ca.pem" : undefined);
  }
  assert.deepEqual(Object.keys(stand.services.backend.networks).sort(), ["db", "recipients", "services"]);
  assert.deepEqual(stand.services.backend.dns, ["192.0.2.12"]);
  assert.equal(stand.services.backend.ports, undefined);
  assert.equal(stand.services.backend.environment.WEBHOOK_ALLOW_PRIVATE_TARGETS, "false");
  assert.equal(stand.services.backend.environment.WEBHOOK_ALLOWED_ORIGINS, "");
});

// Only the VM authority may start this fixture. No fallback to a local
// listener, permissive TLS, hard-coded credentials or production delivery.
for (const smtpPort of [465, 587]) {
  test(`isolatedRecipients: new account verification via local TLS relay ${smtpPort}`, { timeout: 900_000 }, async () => {
    await withIsolation({ project: `relay-${randomUUID()}`, mail: "smtp", smtpPort,
      profile: "signup", webhook: false }, async stand => {
      const { auth, core } = stand.origins;
      const email = `${randomUUID()}@example.test`;
      const status = await new Promise((resolve, reject) => {
        const req = request(new URL("/api/auth/sign-up/email", core), {
          agent: false, ca: readFileSync(stand.caFile), method: "POST", signal: AbortSignal.timeout(15_000),
          headers: { origin: auth, "content-type": "application/json" },
        }, res => { res.resume(); resolve(res.statusCode); });
        req.on("error", reject);
        req.end(JSON.stringify({ email, password: randomUUID(), name: "Private relay" }));
      });
      assert.equal(status, 200);
      const message = await stand.readMail(email);
      assert.ok(message.html.includes(`${auth}/verify-email`));
      const { attempts } = await stand.trace();
      assert.ok(attempts.some(a => a.destinationClass === "smtp" && a.port === smtpPort));
      assert.ok(!attempts.some(a => a.destinationClass === "webhook"));
    });
  });
}
