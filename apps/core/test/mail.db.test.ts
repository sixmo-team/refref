import { once, EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type * as SES from "@aws-sdk/client-sesv2";
import { setImmediate } from "node:timers/promises";
import { schema, type DBType } from "@refref/coredb";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { parseMail, type MailConfig } from "../src/mail.js";
import { htmlPart, withRelay } from "./mail-relay.js";

const env = parseEnv({
  NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", DATABASE_URL: "postgres://localhost/unused",
  REFERRAL_WORKER_ENABLED: "false", LOG_LEVEL: "info", CORE_URL: "http://core.test",
  APP_URL: "http://app.test", AUTH_APP_URL: "http://auth.test",
});
const password = "synthetic-test-password";
const headers = { origin: env.AUTH_APP_URL };
let db: DBType;
let close: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "mail"), { schema });
});
afterAll(async () => { await close?.(); });

it("returns before delivery, drains before close and never emits sensitive diagnostics", async () => {
  const output: string[] = [];
  const gate = new EventEmitter();
  const held = once(gate, "release");
  const started = once(gate, "started");
  const email = "private@example.test";
  const app = await buildApp({
    env, db, logStream: { write: (line) => { output.push(line); } },
    sendEmail: async (_, mail) => {
      gate.emit("started");
      await held;
      throw new Error(`do-not-log ${mail.to} ${mail.link} accept-invitation/private`);
    },
  });
  let closing: Promise<void> | undefined;
  try {
    for (const stream of [process.stdout, process.stderr])
      vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
        output.push(Buffer.from(chunk).toString());
        return true;
      });
    const response = await app.inject({
      method: "POST", url: "/api/auth/sign-up/email", headers, payload: { email, password, name: "Private" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["set-cookie"]).toBeUndefined();
    await started;
    let closed = false;
    closing = app.close().then(() => { closed = true; });
    await setImmediate();
    expect(closed).toBe(false);
  } finally {
    gate.emit("release");
    await (closing ?? app.close());
    vi.restoreAllMocks();
  }
  expect(output.filter((line) => line.includes("Email delivery failed"))).toHaveLength(1);
  expect(output.join(" ")).not.toMatch(/private@example\.test|token=|do-not-log|accept-invitation\/|synthetic-test-password/);
});

async function withMailbox(
  transport: "smtp" | "postbox",
  run: (mail: MailConfig, messages: string[], recipients: () => string[]) => Promise<void>,
) {
  if (transport === "smtp")
    return withRelay("starttls", "accept", async (relay) =>
      run(relay.mail, relay.messages, () =>
        relay.envelope.filter((line) => line.startsWith("RCPT")).map((line) => line.slice(9, -1))),
    );
  const { SESv2Client, SendEmailCommand } = createRequire(import.meta.url)("@aws-sdk/client-sesv2") as typeof SES;
  const messages: string[] = [];
  const recipients: string[] = [];
  const mail = parseMail({
    destination: { transport, host: "postbox.cloud.yandex.net", address: "192.0.2.10", port: 443, tls: "https" },
    settings: {
      REFREF_MAIL_TRANSPORT: transport, REFREF_POSTBOX_FROM: "sender@example.test",
      REFREF_POSTBOX_ACCESS_KEY_ID: "fixture-id", REFREF_POSTBOX_SECRET_ACCESS_KEY: "fixture-key",
    },
  });
  const spy = vi.spyOn(SESv2Client.prototype, "send").mockImplementation(async (command: unknown) => {
    if (!(command instanceof SendEmailCommand)) throw new Error("Unexpected SES action");
    recipients.push(...(command.input.Destination?.ToAddresses ?? []));
    messages.push(command.input.Content?.Simple?.Body?.Html?.Data ?? "");
    return { MessageId: "accepted", $metadata: {} };
  });
  try {
    await run(mail, messages, () => recipients);
  } finally {
    spy.mockRestore();
  }
}

it.each(["smtp", "postbox"] as const)("%s: account lifecycle and invitation resend", async (transport) => {
  await withMailbox(transport, async (mail, messages, recipients) => {
    const logs: string[] = [];
    const app = await buildApp({ db, env: { ...env, mail }, logStream: { write(line) { logs.push(line); } } });
    const email = `${transport}-account@example.test`;
    const post = (path: string, payload: Record<string, string | boolean>, cookie?: string) => app.inject({
      method: "POST", url: `/api/auth/${path}`, payload, headers: cookie ? { ...headers, cookie } : headers,
    });
    const readLink = async (index: number) => {
      await vi.waitFor(() => expect(messages.length).toBe(index + 1), { timeout: 5000 });
      const content = messages[index] ?? "";
      const html = transport === "smtp" ? htmlPart(content) : content;
      expect(/<(?:img|link|script|iframe)\b|url\s*\(|@import/i.test(html)).toBe(false);
      const href = /href="([^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
      if (!href) throw new Error("Missing action");
      return new URL(href);
    };
    const action = async (index: number, page: string) => {
      const link = await readLink(index);
      expect(link.origin + link.pathname).toBe(`${env.AUTH_APP_URL}/${page}`);
      const token = link.searchParams.get("token");
      if (!token) throw new Error("Missing action token");
      return token;
    };
    const verify = async (index: number) => {
      const token = await action(index, "verify-email");
      const result = await app.inject({ method: "GET", url: `/api/auth/verify-email?token=${encodeURIComponent(token)}` });
      expect(result.statusCode).toBe(200);
    };
    try {
      const signup = await post("sign-up/email", { email, name: "Relay", password });
      expect(signup.statusCode).toBe(200);
      expect(signup.headers["set-cookie"]).toBeUndefined();
      await verify(0);
      const [verified] = await db.select().from(schema.user).where(eq(schema.user.email, email));
      expect(verified?.emailVerified).toBe(true);
      expect((await post("sign-in/email", { email, password })).statusCode).toBe(200);
      expect((await post("request-password-reset", { email })).statusCode).toBe(200);
      const newPassword = `${password}-changed`;
      expect((await post("reset-password", { token: await action(1, "reset-password"), newPassword })).statusCode).toBe(200);
      const session = await post("sign-in/email", { email, password: newPassword });
      expect(session.statusCode).toBe(200);
      const cookie = session.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
      if (!verified) throw new Error("No verified account");
      const [membership] = await db.select().from(schema.workspaceMember)
        .where(eq(schema.workspaceMember.userId, verified.id));
      if (!membership) throw new Error("No workspace");
      const invitee = `${transport}-invited@example.test`;
      for (const resend of [false, true]) {
        const response = await post("organization/invite-member", {
          email: invitee, role: "member", organizationId: membership.workspaceId, resend,
        }, cookie);
        expect(response.statusCode).toBe(200);
        const link = await readLink(resend ? 3 : 2);
        expect(link.origin === env.AUTH_APP_URL && link.pathname.startsWith("/accept-invitation/")).toBe(true);
        expect(link.searchParams.get("email") === invitee).toBe(true);
      }
      const newEmail = `${transport}-changed@example.test`;
      expect((await post("change-email", { newEmail }, cookie)).statusCode).toBe(200);
      await verify(4);
      const [changed] = await db.select().from(schema.user).where(eq(schema.user.email, newEmail));
      expect(changed?.id).toBe(verified?.id);
      expect(changed?.emailVerified).toBe(true);
      expect(recipients()).toEqual([email, email, invitee, invitee, newEmail]);
    } finally {
      await app.close();
    }
    expect(logs.join(" ")).not.toMatch(/token=|@example\.test|synthetic-test-password/);
  });
});
