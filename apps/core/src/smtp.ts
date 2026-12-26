import { createRequire } from "node:module";
import type * as Nodemailer from "nodemailer";
import type { EmailSender } from "@refref/auth";
import type { CoreEnv } from "./env.js";
import { checkedSender } from "./mail.js";

export function smtpSender({ mail }: CoreEnv): EmailSender {
  if (mail.transport !== "smtp") throw new Error("SMTP is not configured");
  // Resolve only the selected provider, synchronously before listen.
  const { createTransport } = createRequire(import.meta.url)("nodemailer") as typeof Nodemailer;
  const { address, host, port, from, tls, auth } = mail;
  const client = createTransport({
    host: address,
    port,
    name: "refref.invalid",
    secure: tls === "implicit",
    requireTLS: tls === "starttls",
    tls: { servername: host, rejectUnauthorized: true, minVersion: "TLSv1.2" },
    auth,
    forceAuth: !!auth,
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 10000,
    disableFileAccess: true,
    disableUrlAccess: true,
    debug: false,
    logger: false,
  });
  return checkedSender(async (_, { to, subject, html }) => {
    // An idle timeout alone never fires if the relay trickles reply bytes.
    const result = await client.sendMail({
      from, to, subject, html, envelope: { from, to: [to] }, signal: AbortSignal.timeout(10000),
    });
    if (result.accepted.length !== 1 || result.accepted[0] !== to || result.rejected.length !== 0)
      throw new Error("SMTP rejected recipient");
  });
}
