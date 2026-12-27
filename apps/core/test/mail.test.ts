import type { ClientRequest } from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import { Readable, Writable } from "node:stream";
import type * as SES from "@aws-sdk/client-sesv2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEnv } from "../src/env.js";
import { parseMail } from "../src/mail.js";
import { mailSender } from "../src/mail-sender.js";
import { htmlPart, withRelay } from "./mail-relay.js";

const env = parseEnv({
  NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", DATABASE_URL: "postgres://localhost/unused",
});
const link = "https://auth.example.test/verify-email?token=fixture";
const message = {
  to: "receiver@example.test", subject: "Verify", html: `<a href="${link}">Verify</a>`, link,
};

afterEach(() => vi.restoreAllMocks());

describe("mailBoundary", () => {
  it("fails closed without a test receiver or when a provider throws private diagnostics", async () => {
    expect(() => mailSender(env)).toThrow("Invalid or unauthorized mail configuration");
    const send = mailSender(env, async (_, email) => { throw new Error(email.link); });
    await expect(send("verification", message)).rejects.toEqual(new Error("Email delivery failed"));
  });

  it("rejects oversized or missing Postbox receipts even on a successful HTTP status", async () => {
    const replies = [
      { MessageId: "accepted" },
      { MessageId: " " },
      { MessageId: "accepted", detail: "界".repeat(1500) },
    ];
    // Exercise the SDK's real signing/serialization and response reader without a socket.
    const wire = vi.spyOn(https, "request").mockImplementation((_options, callback: unknown) => {
      if (typeof callback !== "function") throw new Error("Missing HTTPS response handler");
      return new Writable({
        write(_chunk, _, done) {
          callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(replies.shift()))]), {
            statusCode: 200, headers: {},
          }));
          done();
        },
      }) as ClientRequest;
    });
    const mail = parseMail({
      destination: { transport: "postbox", host: "postbox.cloud.yandex.net", address: "192.0.2.10", port: 443, tls: "https" },
      settings: {
        REFREF_MAIL_TRANSPORT: "postbox", REFREF_POSTBOX_FROM: "sender@example.test",
        REFREF_POSTBOX_ACCESS_KEY_ID: "fixture-id", REFREF_POSTBOX_SECRET_ACCESS_KEY: "fixture-key",
      },
    });
    const send = mailSender({ ...env, mail });
    await send("verification", message);
    await expect(send("verification", message)).rejects.toEqual(new Error("Email delivery failed"));
    await expect(send("verification", message)).rejects.toEqual(new Error("Email delivery failed"));
    expect(wire).toHaveBeenCalledTimes(3);
  });

  it("sends only SESv2 simple HTML using Postbox credentials; no fallback or retry", async () => {
    const { SESv2Client, SendEmailCommand } = createRequire(import.meta.url)("@aws-sdk/client-sesv2") as typeof SES;
    const commands: SES.SendEmailCommand[] = [];
    const intercepted = vi.spyOn(SESv2Client.prototype, "send").mockImplementation(async function (
      this: SES.SESv2Client, command: unknown,
    ) {
      if (!(command instanceof SendEmailCommand)) throw new Error("Unexpected SES action");
      commands.push(command);
      if (commands.length > 1) throw new Error("private@example.test do-not-log");
      const credentials = await this.config.credentials();
      expect(credentials.accessKeyId).toBe("fixture-id");
      expect(credentials.sessionToken).toBe("fixture-token");
      expect(await this.config.region()).toBe("ru-central1");
      expect((await this.config.endpoint?.())?.hostname).toBe("postbox.cloud.yandex.net");
      return { MessageId: "accepted", $metadata: {} };
    });
    const mail = parseMail({
      destination: { transport: "postbox", host: "postbox.cloud.yandex.net", address: "192.0.2.10", port: 443, tls: "https" },
      settings: {
        REFREF_MAIL_TRANSPORT: "postbox", REFREF_POSTBOX_FROM: "sender@example.test",
        REFREF_POSTBOX_ACCESS_KEY_ID: "fixture-id", REFREF_POSTBOX_SECRET_ACCESS_KEY: "fixture-key",
        REFREF_POSTBOX_SESSION_TOKEN: "fixture-token",
      },
    });
    const send = mailSender({ ...env, mail });
    await send("verification", message);
    expect(commands[0]?.input).toEqual({
      Destination: { ToAddresses: [message.to] }, FromEmailAddress: "sender@example.test",
      Content: { Simple: { Subject: { Data: "Verify", Charset: "UTF-8" }, Body: { Html: { Data: message.html, Charset: "UTF-8" } } } },
    });
    await expect(send("verification", message)).rejects.toEqual(new Error("Email delivery failed"));
    expect(intercepted).toHaveBeenCalledTimes(2);
  });
});

describe("smtpRoundTrip", () => {
  it.each(["implicit", "starttls"] as const)("accepts one %s envelope and HTML action", async (tls) => {
    await withRelay(tls, "accept", async (relay) => {
      await mailSender({ ...env, mail: relay.mail })("verification", message);
      expect(relay.envelope).toEqual(["MAIL FROM:<sender@example.test>", "RCPT TO:<receiver@example.test>"]);
      const mime = relay.messages[0] ?? "";
      expect(mime).toContain("Subject: Verify\r\n");
      expect(mime).toContain("From: sender@example.test\r\n");
      expect(mime).toContain("To: receiver@example.test\r\n");
      expect(htmlPart(mime)).toContain(`href="${link}"`);
      expect(relay.plaintextSecrets).toBe(false);
    });
  });

  it("delivers an apostrophe in an account address through an operator relay without AUTH", async () => {
    await withRelay("starttls", "unauthenticated", async (relay) => {
      const to = "o'connor+signup@example.test";
      await mailSender({ ...env, mail: relay.mail })("verification", { ...message, to });
      expect(relay.envelope).toEqual(["MAIL FROM:<sender@example.test>", `RCPT TO:<${to}>`]);
      expect(htmlPart(relay.messages[0] ?? "")).toContain(link);
    });
  });

  it("cancels the SMTP transaction on the delivery deadline even with a responsive peer", async () => {
    await withRelay("implicit", "accept", async (relay) => {
      const expired = AbortSignal.abort(new Error("private diagnostic"));
      vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(expired);
      await expect(mailSender({ ...env, mail: relay.mail })("reset", message))
        .rejects.toEqual(new Error("Email delivery failed"));
      expect(relay.envelope).toEqual([]);
      expect(relay.messages).toEqual([]);
    });
  });

  it.each(["no-upgrade", "wrong-name", "expired", "reject", "stall"] as const)("fails closed on %s", async (mode) => {
    await withRelay("starttls", mode, async (relay) => {
      await expect(mailSender({ ...env, mail: relay.mail })("verification", message))
        .rejects.toEqual(new Error("Email delivery failed"));
      expect(relay.messages).toEqual([]);
      expect(relay.plaintextSecrets).toBe(false);
      if (mode === "reject") expect(relay.envelope).toContain("RCPT TO:<receiver@example.test>");
      else expect(relay.envelope).toEqual([]);
    });
  });
});

it.each([
  { REFREF_POSTBOX_ACCESS_KEY_ID: "fixture-id", REFREF_POSTBOX_SECRET_ACCESS_KEY: "fixture-key" },
  { REFREF_POSTBOX_FROM: "sender@example.test" },
  { REFREF_POSTBOX_FROM: "sender@example.test", REFREF_POSTBOX_ACCESS_KEY_ID: "only-id" },
  { REFREF_POSTBOX_FROM: "sender@example.test", REFREF_POSTBOX_SECRET_ACCESS_KEY: "only-secret" },
])(
  "[%#] mailBoundary: absent sender or incomplete explicit Postbox credentials never reach the provider", settings => {
    const { SESv2Client } = createRequire(import.meta.url)("@aws-sdk/client-sesv2") as typeof SES;
    const outbound = vi.spyOn(SESv2Client.prototype, "send");
    expect(() => parseMail({
      destination: { transport: "postbox", host: "postbox.cloud.yandex.net", address: "192.0.2.10", port: 443, tls: "https" },
      settings: { REFREF_MAIL_TRANSPORT: "postbox", ...settings },
    })).toThrow("Invalid or unauthorized mail configuration");
    expect(outbound).not.toHaveBeenCalled();
  },
);
