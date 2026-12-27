import { once, EventEmitter } from "node:events";
import type { ClientRequest } from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import type * as SES from "@aws-sdk/client-sesv2";
import { Writable } from "node:stream";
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
  transport: "smtp" | "postbox" | "resend",
  run: (mail: MailConfig, messages: string[], recipients: () => string[]) => Promise<void>,
) {
  if (transport === "smtp")
    return withRelay("starttls", "accept", async (relay) =>
      run(relay.mail, relay.messages, () =>
        relay.envelope.filter((line) => line.startsWith("RCPT")).map((line) => line.slice(9, -1))),
    );
  const messages: string[] = [];
  const recipients: string[] = [];
  if (transport === "resend") {
    const mail = parseMail({
      destination: { transport, host: "api.resend.com", address: "192.0.2.10", port: 443, tls: "https" },
      settings: {
        REFREF_MAIL_TRANSPORT: transport, REFREF_RESEND_FROM: "sender@example.test", REFREF_RESEND_API_KEY: "fixture-key",
      },
    });
    const wire = vi.spyOn(https, "request").mockImplementation(() => new Writable({
      write(chunk, _, done) {
        const { to, html } = JSON.parse(chunk.toString());
        recipients.push(...to);
        messages.push(html);
        done(new Error("resend-stop-before-transmission"));
      },
    }) as ClientRequest);
    try {
      await run(mail, messages, () => recipients);
    } finally {
      wire.mockRestore();
    }
    return;
  }
  const { SESv2Client, SendEmailCommand } = createRequire(import.meta.url)("@aws-sdk/client-sesv2") as typeof SES;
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
    // Capture only the outgoing command. Never transmit or invent a receipt.
    throw new Error("postbox-stop-before-transmission");
  });
  try {
    await run(mail, messages, () => recipients);
  } finally {
    spy.mockRestore();
  }
}

it.each(["smtp", "postbox", "resend"] as const)("%s capture: account lifecycle and invitation resend", async (transport) => {
  await withMailbox(transport, async (mail, messages, recipients) => {
    const logs: string[] = [];
    const server = (closed: boolean) => buildApp({
      db, env: { ...env, mail, ENABLE_MAGIC_LINK_AUTH: true, DISABLE_SIGN_UP: closed },
      logStream: { write(line) { logs.push(line); } },
    });
    const app = await server(false);
    const email = `${transport}-account@example.test`;
    const post = (path: string, payload: Record<string, string | boolean>, cookie?: string, instance = app) => instance.inject({
      method: "POST", url: `/api/auth/${path}`, payload, headers: cookie ? { ...headers, cookie } : headers,
    });
    const readLink = async (index: number) => {
      await vi.waitFor(() => expect(messages.length).toBe(index + 1), { timeout: 5000 });
      const content = messages[index] ?? "";
      const html = transport === "smtp" ? htmlPart(content) : content;
      expect(/<(?:img|link|script|iframe)\b|url\s*\(|@import/i.test(html)).toBe(false);
      const href = /href="([^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
      if (!href) throw new Error("Missing action");
      return { link: new URL(href), html };
    };
    const action = async (index: number, page: string) => {
      const { link } = await readLink(index);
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
      const invalid = await app.inject({ url: "/api/auth/organization/get-invitation?id=invite-private-marker",
        headers: { ...headers, cookie } });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.body).not.toContain("invite-private-marker");
      // An existing owner can invite even when new registrations are closed.
      const expectedRecipients = [email, email];
      for (const closed of [false, true]) {
        const instance = closed ? await server(true) : app;
        const invitee = `${transport}+${closed ? "closed" : "open"}@example.test`;
        try {
          let invitationId: string | undefined;
          for (const resend of [false, true]) {
            const response = await post("organization/invite-member", {
              email: invitee, role: "member", organizationId: membership.workspaceId, resend,
            }, cookie, instance);
            expect(response.statusCode).toBe(200);
            const { id } = response.json<{ id: string }>();
            if (!id) throw new Error("Missing invitation ID");
            invitationId ??= id;
            expect(id === invitationId).toBe(true);
            const index = expectedRecipients.length;
            const { link, html } = await readLink(index);
            expectedRecipients.push(invitee);
            expect(recipients()[index]).toBe(invitee);
            expect(link.origin).toBe(env.AUTH_APP_URL);
            expect(link.pathname === `/accept-invitation/${id}`).toBe(true);
            expect(link.search).toBe("");
            expect([...new URLSearchParams(link.hash.slice(1))]).toEqual([["email", invitee]]);
            expect(/create an account|sign up|register/i.test(html)).toBe(false);
            expect(/sign in with this email address/i.test(html)).toBe(true);
          }
        } finally {
          if (closed) await instance.close();
        }
      }
      const program = `${env.APP_URL}/participant-portal/join/prog_1`;
      expect((await post("sign-in/magic-link", { email, callbackURL: program })).statusCode).toBe(200);
      const { link } = await readLink(expectedRecipients.length);
      expectedRecipients.push(email);
      expect(link.origin + link.pathname).toBe(`${env.CORE_URL}/api/auth/magic-link/verify`);
      expect(link.searchParams.getAll("callbackURL")).toEqual([program]);
      expect(Boolean(link.searchParams.get("token"))).toBe(true);
      const magic = await app.inject({ method: "GET", url: link.pathname + link.search });
      expect(magic.statusCode).toBe(302);
      expect(magic.headers.location).toBe(program);
      const magicSession = await app.inject({
        method: "GET", url: "/api/auth/get-session",
        headers: { cookie: magic.cookies.map(({ name, value }) => `${name}=${value}`).join("; ") },
      });
      expect(magicSession.statusCode).toBe(200);
      expect(magicSession.json<{ user: { id: string } }>().user.id).toBe(verified.id);
      const newEmail = `${transport}-changed@example.test`;
      expect((await post("change-email", { newEmail }, cookie)).statusCode).toBe(200);
      await verify(expectedRecipients.length);
      const [changed] = await db.select().from(schema.user).where(eq(schema.user.email, newEmail));
      expect(changed?.id).toBe(verified?.id);
      expect(changed?.emailVerified).toBe(true);
      expect(recipients()).toEqual([...expectedRecipients, newEmail]);
    } finally {
      await app.close();
    }
    expect(logs.join(" ")).not.toMatch(/token=|@example\.test|synthetic-test-password|fixture-key|stop-before-transmission|invite-private-marker/);
    expect(logs.filter(line => line.includes("Email delivery failed"))).toHaveLength(
      transport === "smtp" ? 0 : messages.length,
    );
  });
});

it("checkedReturn: malformed reset targets and duplicate callbacks fail before any mail is enqueued", async () => {
  const email = "unsafe-return@example.test";
  const kinds: string[] = [];
  const app = await buildApp({ db, env: { ...env, LOG_LEVEL: "silent" },
    sendEmail: async kind => { kinds.push(kind); } });
  const post = (path: string, fields: Record<string, string>) => app.inject({
    method: "POST", url: `/api/auth/${path}`, headers, payload: { email, ...fields },
  });
  try {
    expect((await post("sign-up/email", { password, name: "Private" })).statusCode).toBe(200);
    const reset = `${env.AUTH_APP_URL}/reset-password`;
    for (const redirectTo of ["https://foreign.example/path", "//foreign.example/path", "/\\foreign.example/path",
      "/participant-portal/join/program?email=private@example.test",
      `${reset}?redirectTo=https%3A%2F%2Fforeign.example`, `${reset}?redirectTo=${env.APP_URL}&redirectTo=${env.APP_URL}`]) {
      for (const address of [email, "absent@example.test"])
        expect((await post("request-password-reset", { email: address, redirectTo })).statusCode).toBe(400);
    }
    const callbackURL = `${env.AUTH_APP_URL}/callback`;
    for (const target of ["https://foreign.example", `${env.APP_URL}/participant-portal/join/p?email=private`,
      `${env.APP_URL}/participant-portal/join/p/../other`, `${env.APP_URL}/dashboard\u0085`]) {
      expect((await post("send-verification-email", { callbackURL: target })).statusCode).toBe(400);
    }
    expect((await post(`send-verification-email?callbackURL=${encodeURIComponent(callbackURL)}`, { callbackURL })).statusCode).toBe(400);
  } finally { await app.close(); }
  expect(kinds).toEqual(["email verification"]);
});

it.each(["request-password-reset", "send-verification-email"])("%s is private while the selected transport is stalled", async path => {
  const reset = path === "request-password-reset";
  const email = `${path}@example.test`;
  const program = `${env.APP_URL}/participant-portal/join/mail_1`;
  const gate = new EventEmitter();
  const held = once(gate, "release");
  const deliveries: { to: string; subject: string; link: string; html: string }[] = [];
  const logs: string[] = [];
  const app = await buildApp({ env, db, logStream: { write(line) { logs.push(line); } },
    sendEmail: async (_, mail) => {
      deliveries.push(mail);
      if (deliveries.length === 1) return;
      await held;
      throw new Error(`unavailable-provider ${mail.to} ${mail.subject} ${mail.link} ${mail.html}`);
    } });
  const post = (route: string, payload: Record<string, string>) => app.inject({
    method: "POST", url: `/api/auth/${route}`, headers, payload,
  });
  try {
    expect((await post("sign-up/email", { email, password, name: "Private", callbackURL: program })).statusCode).toBe(200);
    await vi.waitFor(() => expect(deliveries.length).toBe(1));
    const send = async (target: string) => {
      const response = await post(path, reset ? { email: target, redirectTo: `${env.AUTH_APP_URL}/reset-password` }
        : { email: target, callbackURL: program });
      return { status: response.statusCode, body: response.body, cookie: response.headers["set-cookie"] };
    };
    const existing = await send(email);
    await vi.waitFor(() => expect(deliveries.length).toBe(2));
    expect(existing.status).toBe(200);
    expect(existing.cookie).toBeUndefined();
    expect(await send(`absent-${email}`)).toEqual(existing);
    const action = deliveries[1]!;
    expect(action.to).toBe(email);
    const link = new URL(action.link);
    expect(link.origin + link.pathname).toBe(`${env.AUTH_APP_URL}/${reset ? "reset-password" : "verify-email"}`);
    expect(Boolean(link.searchParams.get("token"))).toBe(true);
    expect(action.subject).toBe(reset ? "Reset your RefRef password" : "Confirm your email address for RefRef");
    expect(action.html.includes(`href="${action.link.replaceAll("&", "&amp;")}"`)).toBe(true);
    if (!reset) expect(link.searchParams.getAll("callbackURL")).toEqual([program]);
    const user = await db.query.user.findFirst({ where: eq(schema.user.email, email) });
    expect(user?.emailVerified).toBe(false);
    expect(await db.$count(schema.workspaceMember, eq(schema.workspaceMember.userId, user!.id))).toBe(0);
    expect(await db.$count(schema.session, eq(schema.session.userId, user!.id))).toBe(0);
  } finally {
    gate.emit("release");
    await app.close();
  }
  expect(deliveries.map(({ to }) => to)).toEqual([email, email]);
  expect(logs.filter(line => line.includes("Email delivery failed"))).toHaveLength(1);
  const output = logs.join(" ");
  expect(output).not.toMatch(/@example\.test|token=|unavailable-provider|<html|href=/i);
  for (const { subject, link, html } of deliveries) {
    for (const secret of [subject, link, html, new URL(link).searchParams.get("token")!])
      expect(output.includes(secret)).toBe(false);
  }
});
