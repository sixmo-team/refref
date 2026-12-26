import { lockInstallation, privateSettings, readSecret } from "./private-env.mjs";
import "@refref/utils/runtime-env";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createDb, schema } from "@refref/coredb";
import { authConfigFromEnv, getAuth } from "@refref/auth";
import { parseLocalSetupEnv } from "../dist/env.js";

const recordDir = "/var/lib/refref-owner";
const recordPath = `${recordDir}/owner.json`;

function previousOwner(installation) {
  const dir = lstatSync(recordDir);
  if (!dir.isDirectory() || dir.uid !== process.geteuid() || (dir.mode & 0o7777) !== 0o700)
    throw new Error("Unsafe owner directory");
  let fd;
  try {
    fd = openSync(recordPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.geteuid() || info.nlink !== 1 ||
        (info.mode & 0o7777) !== 0o600 || info.size > 1024) throw new Error("Unsafe owner file");
    const record = JSON.parse(readFileSync(fd, "utf8"));
    if (record.installation !== installation || !record.userId || !record.workspaceId)
      throw new Error("Mismatched installation");
    return record;
  } finally {
    closeSync(fd);
  }
}

async function checkAndClose(auth, response, userId) {
  const cookie = response.headers.getSetCookie().map(item => item.split(";")[0]).join("; ");
  if (!response.ok || !cookie) throw new Error("Owner verification failed");
  const headers = new Headers({ cookie });
  try {
    const session = await auth.api.getSession({ headers });
    if (session?.user.id !== userId || !session.user.emailVerified) throw new Error("Unexpected account");
  } finally {
    await auth.api.signOut({ headers });
  }
}

async function bootstrap() {
  const env = parseLocalSetupEnv(privateSettings(process.env));
  const installation = process.env.REFREF_INSTALLATION_ID;
  const login = readSecret("refref_owner", /^EMAIL=dev-[0-9a-f-]{36}@refref\.invalid\nPASSWORD=[0-9a-f]{64}$/);
  const [email, password] = login.split("\n").map(line => line.split("=")[1]);
  const db = createDb(env.DATABASE_URL);
  let lease, auth;
  try {
    lease = await lockInstallation(env.DATABASE_URL, installation, "refref:migrate");
    const lock = lease.sql;
    const previous = previousOwner(installation);
    const [existing] = await lock`SELECT id, email_verified FROM public."user" WHERE email = ${email}`;
    if (previous) {
      if (!existing?.email_verified || existing.id !== previous.userId) throw new Error("Owner changed");
    } else {
      const [state] = await lock`SELECT EXISTS (SELECT FROM public."user")
        OR EXISTS (SELECT FROM public.workspace) OR EXISTS (SELECT FROM public.project) AS used`;
      if (state.used) throw new Error("An existing installation needs manual reconciliation");
    }
    let link;
    // Only the in-process setup client can register, never a public handler.
    auth = getAuth(authConfigFromEnv({ ...env, DISABLE_SIGN_UP: Boolean(previous) }, {
      db, schema,
      async sendEmail(kind, mail) {
        if (previous || kind !== "email verification" || mail.to !== email || link)
          throw new Error("Unexpected bootstrap message");
        link = mail.link;
      },
    }));
    let userId = previous?.userId;
    if (!previous) {
      const created = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
      userId = created.user.id;
      await auth.drainMail();
      const url = link && URL.parse(link);
      link = undefined;
      const token = url?.searchParams.get("token");
      if (!token || url.origin !== env.AUTH_APP_URL) throw new Error("Verification unavailable");
      await checkAndClose(auth, await auth.api.verifyEmail({ query: { token }, asResponse: true }), userId);
    }
    const [membership] = await lock`SELECT workspace_id FROM public.workspace_member
      WHERE user_id = ${userId} AND role = 'owner'
      AND (${previous?.workspaceId ?? null}::text IS NULL OR workspace_id = ${previous?.workspaceId ?? null})
      ORDER BY created_at, id LIMIT 1`;
    if (!membership) throw new Error("Owner membership missing");
    await checkAndClose(auth, await auth.api.signInEmail({ body: { email, password }, asResponse: true }), userId);
    if (!previous) {
      const record = JSON.stringify({ installation, userId, workspaceId: membership.workspace_id });
      writeFileSync(recordPath, record, { mode: 0o600, flag: "wx", flush: true });
    }
  } finally {
    try {
      await auth?.drainMail();
    } finally {
      try { await db.$client.end({ timeout: 5 }); }
      finally { await lease?.release(); }
    }
  }
}

bootstrap().catch(() => {
  console.error("Private bootstrap refused or failed. Reconcile ownership before retrying.");
  process.exitCode = 1;
});
