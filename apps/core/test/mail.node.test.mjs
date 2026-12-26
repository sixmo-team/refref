import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

// Core emits .js specifiers. Resolve just its local sources under strip-types.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@aws-sdk/client-sesv2" || specifier === "nodemailer")
      throw new Error("Unselected providers are unavailable in this test");
    if (context.parentURL?.startsWith(new URL("../src/", import.meta.url).href) && specifier.startsWith("./"))
      specifier = specifier.replace(/\.js$/, ".ts");
    return next(specifier, context);
  },
});
const { parseMail, readMailProfile } = await import("../src/mail.ts");
const { mailSender } = await import("../src/mail-sender.ts");
const from = "sender@example.test";
const to = "account+tag@example.test";
const message = { to, subject: "Confirm", html: "<p>Verify</p>", link: "private-action" };
const smtp = {
  settings: { REFREF_MAIL_TRANSPORT: "smtp", REFREF_SMTP_FROM: from, REFREF_SMTP_HOST: "smtp.refref.test", REFREF_SMTP_PORT: "587", REFREF_SMTP_TLS: "starttls" },
  destination: { transport: "smtp", host: "smtp.refref.test", address: "192.0.2.9", port: 587, tls: "starttls" },
};
const postbox = {
  settings: { REFREF_MAIL_TRANSPORT: "postbox", REFREF_POSTBOX_FROM: from, REFREF_POSTBOX_ACCESS_KEY_ID: "test-id", REFREF_POSTBOX_SECRET_ACCESS_KEY: "test-secret" },
  destination: { transport: "postbox", host: "postbox.cloud.yandex.net", address: "192.0.2.9", port: 443, tls: "https" },
};
const resend = {
  settings: { REFREF_MAIL_TRANSPORT: "resend", REFREF_RESEND_FROM: from, REFREF_RESEND_API_KEY: "test-key" },
  destination: { transport: "resend", host: "api.resend.com", address: "192.0.2.10", port: 443, tls: "https" },
};
const invalid = (fn) => assert.throws(fn, { message: "Invalid or unauthorized mail configuration" });

test("mailBoundary: explicit choice and independent exact TLS destination are mandatory", () => {
  for (const profile of [smtp, postbox, resend]) {
    const { destination, settings } = profile;
    assert.equal(parseMail(profile).transport, destination.transport);
    for (const key of Object.keys(settings)) {
      for (const value of [undefined, "", "  ", "do-not-log\n"]) {
        invalid(() => parseMail({ destination, settings: { ...settings, [key]: value } }));
      }
    }
    for (const bad of [{ host: "other.example.test" }, { address: "metadata.google.internal" }, { address: "169.254.169.254" }, { port: 80 }, { tls: "plaintext" }, { transport: "capture" }])
      invalid(() => parseMail({ settings, destination: { ...destination, ...bad } }));
    for (const key of ["AWS_SECRET_ACCESS_KEY", "RESEND_API_KEY", "REFREF_SMTP_URL", "REFREF_POSTBOX_ENDPOINT", "REFREF_RESEND_ENDPOINT"])
      invalid(() => parseMail({ destination, settings: { ...settings, [key]: "do-not-log" } }));
    invalid(() => parseMail({ settings }));
    invalid(() => parseMail({ destination, settings: { ...settings, ...smtp.settings, ...resend.settings } }));
  }
  for (const bad of [{ REFREF_SMTP_PORT: "0" }, { REFREF_SMTP_PORT: "65536" }, { REFREF_SMTP_PORT: "587.0" }, { REFREF_SMTP_USER: "u" }, { REFREF_SMTP_PASSWORD: "do-not-log" }, { REFREF_SMTP_FROM: "A <a@b.test>" }, { REFREF_SMTP_FROM: `${to},${from}` }])
    invalid(() => parseMail({ ...smtp, settings: { ...smtp.settings, ...bad } }));
  for (const host of ["localhost", "127.0.0.1", "user@relay.test", "relay.test/path", "a..b", "smtp.test:25", "*.example.test"])
    invalid(() => parseMail({ settings: { ...smtp.settings, REFREF_SMTP_HOST: host }, destination: { ...smtp.destination, host } }));
});

test("mailBoundary: only a private read-only regular descriptor, never ambient or file capture", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "refref-mail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "profile.json");
  const source = { REFREF_MAIL_FILE: file };
  invalid(() => readMailProfile({}));
  invalid(() => readMailProfile(source));
  writeFileSync(file, JSON.stringify(smtp), { mode: 0o600 });
  invalid(() => readMailProfile(source));
  chmodSync(file, 0o400);
  assert.equal(readMailProfile(source).transport, "smtp");
  invalid(() => readMailProfile({ ...source, ...resend.settings }));
  for (const extra of [{ AWS_SECRET_ACCESS_KEY: "private" }, { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, { NODE_DEBUG: "http,https" }])
    invalid(() => readMailProfile({ ...source, ...extra }));
  symlinkSync(file, file + "-link");
  invalid(() => readMailProfile({ REFREF_MAIL_FILE: file + "-link" }));
  for (const text of ["do-not-log", JSON.stringify({ settings: { REFREF_MAIL_TRANSPORT: "capture" } })]) {
    chmodSync(file, 0o600);
    writeFileSync(file, text);
    chmodSync(file, 0o400);
    invalid(() => readMailProfile({ ...source, NODE_ENV: "test" }));
  }
});

test("capture needs a test process and explicit receiver; rejects address lists and header injection", async () => {
  const source = { NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture" };
  const env = { NODE_ENV: "test", mail: readMailProfile(source) };
  const inbox = [];
  const receive = async (_, email) => { inbox.push(email); };
  invalid(() => readMailProfile({ ...source, NODE_ENV: "production" }));
  invalid(() => readMailProfile({ ...source, REFREF_RESEND_API_KEY: "private" }));
  invalid(() => mailSender(env));
  invalid(() => mailSender({ ...env, NODE_ENV: "production" }, receive));
  invalid(() => mailSender({ ...env, mail: parseMail(resend) }, receive));
  const send = mailSender(env, receive);
  const account = { ...message, to: "o'connor+signup@example.test" };
  await send("verification", account);
  for (const bad of [{ to: `${to},${from}` }, { to: `${to}\n` }, { to: "test..name@example.test" }, { to: "a@b.test\r\nBcc: other@c.test" }, { subject: "hello\r\nBcc: other@b.test" }, { html: { path: "file:///x" } }])
    await assert.rejects(send("verification", { ...message, ...bad }), { message: "Email delivery failed" });
  assert.deepEqual(inbox, [account]);
});

test("Resend pins the TLS connection, sends only rendered content, refuses redirects and provider failures without retries", async (t) => {
  const requests = [];
  const responses = [
    [200, '{"id":"accepted"}'], [307, ""], [429, "do-not-log"], [200, '{"error":"private"}'],
    [200, "not-json"], [200, JSON.stringify({ id: "accepted", detail: "界".repeat(1500) })],
  ];
  const expectedRequests = responses.length;
  t.mock.method(https, "request", (options) => {
    const request = new EventEmitter();
    request.end = (body) => {
      requests.push({ options, body });
      const [statusCode, text] = responses.shift();
      request.emit("response", Object.assign(Readable.from([Buffer.from(text)]), { statusCode }));
    };
    return request;
  });
  const send = mailSender({ mail: parseMail(resend) });
  await send("verification", message);
  const { options, body } = requests[0];
  assert.equal(options.hostname, "192.0.2.10");
  assert.equal(options.servername, "api.resend.com");
  assert.equal(options.headers.host, "api.resend.com");
  assert.equal(options.path, "/emails");
  assert.equal(options.headers.authorization, "Bearer test-key");
  assert.deepEqual(JSON.parse(body), { from, to: [to], subject: message.subject, html: message.html });
  for (let i = 1; i < expectedRequests; i++)
    await assert.rejects(send("verification", message), { message: "Email delivery failed" });
  assert.equal(requests.length, expectedRequests);
});

test("Resend abort after response headers rejects cleanly without a process error", async (t) => {
  const request = new EventEmitter();
  const response = Object.assign(new Readable({ read() {} }), { statusCode: 200 });
  request.end = () => request.emit("response", response);
  t.mock.method(https, "request", () => request);
  const pending = mailSender({ mail: parseMail(resend) })("reset", message);
  await setImmediate();
  try {
    assert.equal(request.emit("error", new Error("do-not-log")), true);
  } finally {
    response.destroy();
    await assert.rejects(pending, { message: "Email delivery failed" });
  }
});
