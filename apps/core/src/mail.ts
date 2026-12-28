import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { isAbsolute } from "node:path";
import type { EmailSender } from "@refref/auth";

// P02 mounts one operator-approved descriptor in Core only. The destination
// comes from the network admission, not from resolving the configured host.
type Destination = { host: string; address: string; port: number; from: string };
export type MailConfig =
  | { transport: "capture" }
  | (Destination & {
      transport: "smtp";
      tls: "implicit" | "starttls";
      auth?: { user: string; pass: string };
    })
  | (Destination & {
      transport: "postbox";
      credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
    })
  | (Destination & { transport: "resend"; apiKey: string });

function invalid(): never {
  throw new Error("Invalid or unauthorized mail configuration");
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !/\p{Cc}/u.test(value);
}

function hostname(value: string) {
  return value.length <= 253 && /\.[a-z]{2,63}$/i.test(value) &&
    value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

// A single ASCII addr-spec, not a provider-specific address list, display
// name, comment, quoted local part or literal host.
function mailbox(value: unknown): value is string {
  if (!text(value) || value.length > 254) return false;
  const at = value.indexOf("@");
  return at > 0 && at <= 64 && /^[a-z0-9_'+%-]+(?:\.[a-z0-9_'+%-]+)*$/i.test(value.slice(0, at)) &&
    hostname(value.slice(at + 1));
}

const denied = new BlockList();
for (const [network, bits] of [["0.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 3]] as const)
  denied.addSubnet(network, bits);
for (const [network, bits] of [
  ["::", 96], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96],
  ["64:ff9b:1::", 48], ["2001::", 32], ["2002::", 16],
] as const)
  denied.addSubnet(network, bits, "ipv6");
const privateRelay = new BlockList();
for (const [network, bits] of [["10.0.0.0", 8], ["127.0.0.0", 8], ["100.64.0.0", 10], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const)
  privateRelay.addSubnet(network, bits);
privateRelay.addSubnet("fc00::", 7, "ipv6");

// Only this nonsecret projection may be sent to the VM's isolation authorities.
export function parseMailDestination(destination: unknown) {
  if (!record(destination) || Object.keys(destination).length !== 5) invalid();
  const { transport, host, address, port, tls } = destination;
  if (transport !== "smtp" && transport !== "postbox" && transport !== "resend") invalid();
  if (!text(host) || !hostname(host) ||
      typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !text(address) || !isIP(address) || address.includes("%")) invalid();
  const family = isIP(address) === 4 ? "ipv4" : "ipv6";
  if (denied.check(address, family) || (transport !== "smtp" && privateRelay.check(address, family))) invalid();
  if (transport === "smtp") {
    if (tls !== "implicit" && tls !== "starttls") invalid();
    return { transport, host, address, port, tls } as const;
  }
  if (tls !== "https" || port !== 443 ||
      host !== (transport === "resend" ? "api.resend.com" : "postbox.cloud.yandex.net")) invalid();
  return { transport, host, address, port, tls } as const;
}

export function parseMail(profile: unknown): MailConfig {
  return parseDescriptor(profile).mail;
}

function parseDescriptor(profile: unknown) {
  if (!record(profile) || Object.keys(profile).length !== 2) invalid();
  const { settings } = profile;
  const destination = parseMailDestination(profile.destination);
  const { transport, host, address, port, tls } = destination;
  if (!record(settings) || settings.REFREF_MAIL_TRANSPORT !== transport) invalid();
  const prefix = `REFREF_${transport.toUpperCase()}_`;
  const fields = transport === "smtp" ? ["HOST", "PORT", "TLS", "USER", "PASSWORD"]
    : transport === "postbox" ? ["ACCESS_KEY_ID", "SECRET_ACCESS_KEY", "SESSION_TOKEN"] : ["API_KEY"];
  const allowed = new Set(["REFREF_MAIL_TRANSPORT", `${prefix}FROM`, ...fields.map((field) => prefix + field)]);
  for (const [key, value] of Object.entries(settings))
    if (!allowed.has(key) || !text(value)) invalid();
  const from = settings[`${prefix}FROM`];
  if (!mailbox(from)) invalid();
  const endpoint = { host, address, port, from };
  let mail: MailConfig;
  if (transport === "smtp") {
    const { REFREF_SMTP_USER: user, REFREF_SMTP_PASSWORD: pass } = settings;
    if (settings.REFREF_SMTP_HOST !== host || settings.REFREF_SMTP_PORT !== String(port) ||
        settings.REFREF_SMTP_TLS !== tls ||
        (user === undefined) !== (pass === undefined)) invalid();
    const auth = text(user) && text(pass) ? { user, pass } : undefined;
    mail = { ...endpoint, transport, tls, auth };
  } else if (transport === "resend") {
    const apiKey = settings.REFREF_RESEND_API_KEY;
    if (!text(apiKey) || !/^[!-~]+$/.test(apiKey)) invalid();
    mail = { ...endpoint, transport, apiKey };
  } else {
    const { REFREF_POSTBOX_ACCESS_KEY_ID: accessKeyId, REFREF_POSTBOX_SECRET_ACCESS_KEY: secretAccessKey,
      REFREF_POSTBOX_SESSION_TOKEN: sessionToken } = settings;
    if (!text(accessKeyId) || !text(secretAccessKey) ||
        !/^[\w-]+$/.test(accessKeyId) || !/^[!-~]+$/.test(secretAccessKey) ||
        (sessionToken !== undefined && (!text(sessionToken) || !/^[!-~]+$/.test(sessionToken)))) invalid();
    mail = { ...endpoint, transport, credentials: { accessKeyId, secretAccessKey, sessionToken } };
  }
  return { destination, mail };
}

export function readMailProfile(source: NodeJS.ProcessEnv): MailConfig {
  const file = source.REFREF_MAIL_FILE;
  // Node's HTTP debug output can include Authorization and signed headers.
  if (source.NODE_TLS_REJECT_UNAUTHORIZED === "0" || source.NODE_DEBUG) invalid();
  const capture = source.NODE_ENV === "test" && source.REFREF_MAIL_TRANSPORT === "capture";
  for (const name of Object.keys(source)) {
    if (/^(?:REFREF_(?:MAIL|SMTP|POSTBOX|RESEND)_|RESEND_API_KEY$|AWS_)/.test(name) &&
        name !== (capture ? "REFREF_MAIL_TRANSPORT" : "REFREF_MAIL_FILE")) invalid();
  }
  if (capture) return { transport: "capture" };
  return readMailDescriptor(file).mail;
}

// The operator stages the exact validated bytes, never a second read of a
// replaceable path. Only the operator's own original may still be writable.
export function readMailDescriptor(file: unknown, operatorOriginal = false) {
  if (!text(file) || !isAbsolute(file)) invalid();
  try {
    if (realpathSync(file) !== file) invalid();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      const mode = stat.mode & 0o7777;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384 ||
          (mode !== 0o400 && !(operatorOriginal && mode === 0o600)) ||
          (stat.uid !== process.geteuid?.() && (operatorOriginal || stat.uid !== 0))) invalid();
      const bytes = readFileSync(fd);
      const { mail, destination } = parseDescriptor(JSON.parse(bytes.toString("utf8")));
      return { bytes, mail, destination };
    } finally {
      closeSync(fd);
    }
  } catch {
    // Neither filesystem diagnostics nor malformed JSON belongs in logs.
    invalid();
  }
}

/** Bound both accepted and rejected HTTPS replies before JSON decoding. */
export async function readMailReply(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 4096) throw new Error("Invalid mail provider response");
    chunks.push(chunk);
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
}

/** Never propagate SDK errors, bearer links, recipients or transport responses. */
export function checkedSender(deliver: EmailSender): EmailSender {
  return async (kind, email) => {
    try {
      if (!mailbox(email.to) || !text(email.subject) || typeof email.html !== "string" || !email.html) invalid();
      await deliver(kind, email);
    } catch {
      throw new Error("Email delivery failed");
    }
  };
}
