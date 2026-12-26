import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { request } from "node:https";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testReceiver } from "./test-receiver.mjs";

test("isolated receiver verifies TLS name, event ID and exact signed bytes, including rotation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "webhook-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=receiver.refref.test", "-addext", "subjectAltName=DNS:receiver.refref.test",
    "-keyout", "key.pem", "-out", "cert.pem"], { cwd: dir, stdio: "pipe" });
  const key = readFileSync(join(dir, "key.pem"));
  const cert = readFileSync(join(dir, "cert.pem"));
  const issued = randomBytes(32);
  const receiver = testReceiver({ key, cert }, `whsec_${issued.toString("base64")}`);
  receiver.server.listen(0, "127.0.0.1");
  await once(receiver.server, "listening");
  t.after(() => receiver.server.close());
  const id = "wev_test_synthetic";
  const body = JSON.stringify({ id, type: "participant.created", data: { name: "Мария" } });
  function post(payload, signed = body, age = 0, servername = "receiver.refref.test") {
    const timestamp = Math.floor(Date.now() / 1000) - age;
    const hmac = createHmac("sha256", issued).update(`${id}.${timestamp}.${signed}`).digest("base64");
    return new Promise((resolve, reject) => {
      const client = request({ host: "127.0.0.1", port: receiver.server.address().port, ca: cert, servername,
        path: "/events", method: "POST", agent: false, headers: {
          "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,old v1,${hmac}`,
        } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      client.on("error", reject);
      client.end(payload);
    });
  }
  await assert.rejects(post(body, body, 0, "wrong.refref.test"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  assert.equal(await post(`${body} `), 401);
  assert.equal(await post(body, body, 310), 401);
  const other = JSON.stringify({ id: "wev_other" });
  assert.equal(await post(other, other), 400);
  assert.deepEqual(receiver.take(), []);
  receiver.respond(503);
  assert.equal(await post(body), 503);
  receiver.respond(202);
  assert.equal(await post(body), 202);
  assert.deepEqual(receiver.take(), [{ id, status: 503, body }, { id, status: 202, body }]);
  assert.deepEqual(receiver.take(), []);
});
