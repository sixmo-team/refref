/**
 * Prepares the demo of a local RefRef, without manual steps:
 *
 * 1. A Console user with a verified email, through Better Auth: the sign-up
 *    and the verification that the auth app does. Sign-up gives the user a
 *    personal Workspace.
 * 2. The demo configuration of `@refref/referral` in that Workspace: the
 *    ACME Project (Live and Sandbox), a Live API key, the Project client
 *    secret, and an active referral Program that pays its referrer 20% of
 *    each sale.
 *
 * The demo store (`apps/acme`) uses the same API key and client secret. The
 * script is repeatable. It needs a migrated database (`DATABASE_URL`) and
 * the auth variables of core. The isolated demo supplies its own secrets.
 */
import "@refref/utils/runtime-env";
import { authConfigFromEnv, getAuth } from "@refref/auth";
import { schema } from "@refref/coredb";
import { demoLandingUrl, seedDemoData } from "@refref/referral/seed";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { parseLocalSetupEnv } from "../src/env.js";

function secret(name: string) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing ${name}`);
  return value;
}

const demo = {
  email: process.env.REFREF_DEMO_EMAIL || "demo@example.com",
  password: secret("REFREF_DEMO_PASSWORD"),
  apiKey: secret("REFREF_SEED_API_KEY"),
  clientSecret: secret("REFREF_SEED_CLIENT_SECRET"),
  landingPageUrl: process.env.REFREF_SEED_LANDING_URL || demoLandingUrl,
};

const installation = secret("REFREF_DEMO_ID");
if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(installation) ||
    !/^postgres:\/\/refref_demo:[0-9a-f]{64}@postgres:5432\/refref_demo$/.test(process.env.DATABASE_URL ?? "") ||
    demo.landingPageUrl !== demoLandingUrl || demo.password.length < 16 ||
    Math.min(demo.apiKey.length, demo.clientSecret.length) < 32 ||
    new Set([demo.password, demo.apiKey, demo.clientSecret]).size !== 3 ||
    Object.keys(process.env).some((key) => /^PG[A-Z]/.test(key)))
  throw new Error("Invalid isolated demo configuration");
const env = parseLocalSetupEnv(process.env);
const client = postgres(env.DATABASE_URL, { onnotice: () => undefined });
const db = drizzle(client, { schema });

// Only the new demo user's link, consumed in this process.
let verificationLink: string | undefined;
const auth = getAuth(
  authConfigFromEnv(env, {
    db,
    schema,
    sendEmail: async (kind, email) => {
      if (kind !== "email verification" || email.to !== demo.email || verificationLink)
        throw new Error("Unexpected demo mail");
      verificationLink = email.link;
    },
  }),
);

const demoUser = async () =>
  (
    await db
      .select({ id: schema.user.id, verified: schema.user.emailVerified })
      .from(schema.user)
      .where(eq(schema.user.email, demo.email))
  )[0];

async function endDemoSession(response: Response, expectedId: string) {
  const cookie = response.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");
  if (!response.ok || !cookie) throw new Error("Demo sign-in failed");
  const headers = new Headers({ cookie });
  const session = await auth.api.getSession({ headers });
  await auth.api.signOut({ headers });
  if (session?.user.id !== expectedId) throw new Error("Unexpected demo account");
}

try {
  const [target] = await client`
    SELECT current_database() = 'refref_demo' AND current_user = 'refref_demo'
      AND (SELECT marker::text FROM refref_guard.installation) = ${installation}
      AND current_setting('server_version_num')::integer / 10000 = 16 AS valid`;
  if (!target?.valid) throw new Error("Wrong installation");
  const [record] = await client`SELECT user_id, workspace_id FROM refref_guard.demo_owner`;
  let user = await demoUser();
  if (record ? record.user_id !== user?.id : Boolean(user)) throw new Error("Existing account does not belong to this demo");
  if (!record) {
    const [existing] = await client`SELECT 1 FROM public."user" LIMIT 1`;
    if (existing) throw new Error("Demo registration requires a new installation");
  }
  if (!user) {
    const created = await auth.api.signUpEmail({
      body: { name: "Demo", email: demo.email, password: demo.password },
    });
    await auth.drainMail();
    const token =
      verificationLink && new URL(verificationLink).searchParams.get("token");
    if (!token) throw new Error("The demo user got no verification link.");
    verificationLink = undefined;
    await endDemoSession(
      await auth.api.verifyEmail({ query: { token }, asResponse: true }),
      created.user.id,
    );
    user = await demoUser();
    if (!user?.verified || user.id !== created.user.id)
      throw new Error("The demo user is not verified.");
  } else {
    if (!user.verified) throw new Error("Existing demo account needs verification.");
    await endDemoSession(
      await auth.api.signInEmail({
        body: { email: demo.email, password: demo.password },
        asResponse: true,
      }),
      user.id,
    );
  }
  const [membership] = await db
    .select({ workspaceId: schema.workspaceMember.workspaceId })
    .from(schema.workspaceMember)
    .where(eq(schema.workspaceMember.userId, user.id))
    .orderBy(asc(schema.workspaceMember.createdAt))
    .limit(1);
  if (!membership) throw new Error("The demo user has no Workspace.");
  if (record && record.workspace_id !== membership.workspaceId)
    throw new Error("Demo Workspace changed");
  if (!record) await client`INSERT INTO refref_guard.demo_owner (user_id, workspace_id)
    VALUES (${user.id}, ${membership.workspaceId})`;
  const ids = await seedDemoData(db, {
    apiKey: demo.apiKey,
    clientSecret: demo.clientSecret,
    landingPageUrl: demo.landingPageUrl,
    workspaceId: membership.workspaceId,
  });
  console.log(
    [
      "The RefRef demo is ready.",
      `  Console:    ${env.APP_URL}`,
      `  Demo store: ${new URL(demo.landingPageUrl).origin}`,
      `  Workspace:  ${ids.workspaceId}`,
      `  Project:    ${ids.projectId} (Sandbox: ${ids.sandboxProjectId})`,
      `  Program:    ${ids.programId}`,
    ].join("\n"),
  );
} catch {
  throw new Error("Demo setup failed");
} finally {
  await auth.drainMail();
  await client.end({ timeout: 5 });
}
