import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createSecureContext, getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { parseMail, type MailConfig } from "../src/mail.js";

// A non-forwarding loopback relay. No reusable private key, public port,
// credential store or mailbox file. Trust the fixture only in this worker.
export async function withRelay(
  tls: "implicit" | "starttls",
  mode: "accept" | "unauthenticated" | "reject" | "no-upgrade" | "stall" | "expired" | "wrong-name",
  run: (relay: {
    mail: MailConfig;
    profile: { destination: object; settings: object };
    messages: string[];
    envelope: string[];
    plaintextSecrets: boolean;
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "mail-tls-"));
  const trusted = getCACertificates();
  const host = "smtp.refref.test";
  const sockets = new Set<Socket>();
  const server = createServer();
  try {
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${host}`,
      "-addext", `subjectAltName=DNS:${mode === "wrong-name" ? "wrong.refref.test" : host}`], { stdio: "ignore" });
    let pem = readFileSync(cert, "utf8");
    if (mode === "expired") {
      // New OpenSSL refuses an end date earlier than the start date.
      const help = spawnSync("openssl", ["x509", "-help"], { encoding: "utf8" });
      const dates = (help.stdout + help.stderr).includes("-not_before")
        ? ["-not_before", "20200101000000Z", "-not_after", "20200102000000Z"]
        : ["-days", "-1"];
      pem = execFileSync("openssl", ["x509", "-in", cert, "-signkey", key, ...dates], { encoding: "utf8" });
    }
    const secureContext = createSecureContext({ cert: pem, key: readFileSync(key) });
    setDefaultCACertificates([pem]);
    const inbox = { messages: [] as string[], envelope: [] as string[], plaintextSecrets: false };
    function listen(socket: Socket, greet: boolean) {
      const encrypted = socket instanceof TLSSocket;
      let authenticated = false;
      let data: string[] | undefined;
      const lines = createInterface({ input: socket, crlfDelay: Infinity });
      socket.on("error", () => socket.destroy());
      lines.on("error", () => socket.destroy());
      lines.on("line", (line) => {
        if (data) {
          if (line !== ".") return void data.push(line.replace(/^\.\./, "."));
          inbox.messages.push(data.join("\r\n"));
          data = undefined;
          socket.write("250 queued\r\n");
        } else if (line.startsWith("EHLO ")) {
          socket.write(!encrypted && mode !== "no-upgrade" ? "250-local\r\n250 STARTTLS\r\n" : "250-local\r\n250 AUTH PLAIN\r\n");
        } else if (line === "STARTTLS" && !encrypted && mode !== "no-upgrade") {
          lines.close();
          socket.write("220 upgrade\r\n");
          listen(new TLSSocket(socket, { isServer: true, secureContext }), false);
        } else if (!encrypted) {
          if (/^(AUTH|MAIL|RCPT|DATA)/.test(line)) inbox.plaintextSecrets = true;
          socket.end("454 TLS unavailable\r\n");
        } else if (line.startsWith("AUTH PLAIN ")) {
          const credentials = Buffer.from(line.slice("AUTH PLAIN ".length), "base64").toString();
          authenticated = credentials === "\0fixture\0synthetic-only" && mode !== "unauthenticated";
          socket.write(authenticated ? "235 authenticated\r\n" : "535 authentication failed\r\n");
        } else if (/^(MAIL FROM|RCPT TO):/.test(line)) {
          if (!authenticated && mode !== "unauthenticated") return void socket.end("530 authentication required\r\n");
          inbox.envelope.push(line);
          socket.write(mode === "reject" && line.startsWith("RCPT") ? "550 do-not-log\r\n" : "250 ok\r\n");
        } else if (line === "DATA") {
          data = [];
          socket.write("354 start data\r\n");
        } else socket.end("221 bye\r\n");
      });
      if (greet) socket.write("220 local relay\r\n");
    }
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      if (mode === "stall") return;
      listen(tls === "implicit" ? new TLSSocket(socket, { isServer: true, secureContext }) : socket, true);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new Error("Missing test relay port");
    const profile = {
      destination: { transport: "smtp", host, address: "127.0.0.1", port: bound.port, tls },
      settings: {
        REFREF_MAIL_TRANSPORT: "smtp", REFREF_SMTP_HOST: host, REFREF_SMTP_FROM: "sender@example.test",
        REFREF_SMTP_PORT: String(bound.port), REFREF_SMTP_TLS: tls,
        ...(mode === "unauthenticated" ? {} : { REFREF_SMTP_USER: "fixture", REFREF_SMTP_PASSWORD: "synthetic-only" }),
      },
    };
    await run({ profile, mail: parseMail(profile), messages: inbox.messages, envelope: inbox.envelope,
      get plaintextSecrets() { return inbox.plaintextSecrets; } });
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await server[Symbol.asyncDispose]();
    setDefaultCACertificates(trusted);
    rmSync(dir, { recursive: true, force: true });
  }
}

export function htmlPart(message: string) {
  const [headers, ...parts] = message.split("\r\n\r\n");
  const body = parts.join("\r\n\r\n");
  if (/content-transfer-encoding: base64/i.test(headers ?? "")) return Buffer.from(body, "base64").toString();
  if (!/content-transfer-encoding: quoted-printable/i.test(headers ?? "")) return body;
  return Buffer.from(body.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), "latin1").toString();
}
