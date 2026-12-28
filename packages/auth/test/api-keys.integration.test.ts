import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { partnerSchema, schema, type DBType } from "@refref/coredb";
import * as templates from "@refref/email-templates";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { migratedDatabase } from "../../coredb/test/tenant-world.js";
import {
  apiKeyEnvironment,
  authConfigFromEnv,
  authEnvSchema,
  getAuth,
  type Auth,
} from "../src/index.js";
import { readableWorkspaceSlug } from "../src/workspace-slug.js";
import {
  newestEmail,
  openVerificationLink,
  sentEmails,
  testEmailSender,
} from "./mail-stub.js";
let cluster: Awaited<ReturnType<typeof startPostgres>> | undefined;
let db: DBType;
let auth: Auth;
let sequence = 0;
const logs: { message: string; meta?: Record<string, unknown> }[] = [];
const log = (message: string, meta?: Record<string, unknown>) =>
  logs.push({ message, meta });
const logger = { info: log, error: log };
const password = "correct-horse-battery-staple";
const coreURL = "https://core.example.test";
const authAppURL = "https://auth.example.test";
const webappURL = "https://app.example.test";

// Each instance acts as one process on the same database.
function createAuth(options: Partial<Parameters<typeof getAuth>[0]> = {}) {
  return getAuth({
    baseURL: "http://localhost:3000",
    linkBaseURL: authAppURL,
    trustedOrigins: [webappURL, authAppURL],
    sendEmail: testEmailSender,
    db,
    schema,
    enabledSocialAuth: [],
    enablePasswordAuth: true,
    logger,
    ...options,
  });
}

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= "auth-integration-test-secret-0123456789";
  cluster = await startPostgres();
  db = drizzle(await migratedDatabase(cluster, "auth"), { schema });
  auth = createAuth();
}, 60_000);
afterAll(async () => {
  await cluster?.close();
}, 15_000);

// Sends a request through the HTTP handler, as the Console does, so the
// database hooks run inside a real request.
async function post(
  instance: Auth,
  path: string,
  body: unknown,
  origin = "http://localhost:3000",
  headers: Record<string, string> = {},
) {
  const { baseURL } = await instance.$context;
  return instance.handler(
    new Request(`${baseURL}${path}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", origin },
      body: JSON.stringify(body),
    }),
  );
}

function nextEmail() {
  sequence += 1;
  return `user${sequence}@example.com`;
}

async function signUp(email = nextEmail(), instance = auth, origin?: string) {
  const name = `User ${sequence}`;
  const response = await post(
    instance,
    "/sign-up/email",
    { email, password, name },
    origin,
  );
  if (!response.ok) throw new Error(`Sign-up failed: ${await response.text()}`);
  const { user } = (await response.json()) as { user: { id: string } };
  const cookie = await verifyEmail(email, instance);
  return { userId: user.id, email, name, headers: new Headers({ cookie }) };
}

async function verifyEmail(email: string, instance = auth) {
  await instance.drainMail();
  const response = await openVerificationLink(
    instance,
    newestEmail(email).link,
  );
  if (!response.ok)
    throw new Error(`Verification failed: ${await response.text()}`);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Verification did not set a session cookie.");
  return cookie;
}

const signIn = (email: string, instance = auth) =>
  post(instance, "/sign-in/email", { email, password });

// A `@refref/id` ID: the entity prefix and a 24-character CUID2.
const prefixedId = (prefix: string) => new RegExp(`^${prefix}_[a-z0-9]+$`);

const memberships = (userId: string) =>
  db
    .select({
      workspaceId: schema.workspaceMember.workspaceId,
      role: schema.workspaceMember.role,
    })
    .from(schema.workspaceMember)
    .where(eq(schema.workspaceMember.userId, userId));

// The sign-up hook creates a personal Workspace owned by the new user.
async function ownedWorkspaceId(userId: string) {
  const [membership] = await db
    .select()
    .from(schema.workspaceMember)
    .where(
      and(
        eq(schema.workspaceMember.userId, userId),
        eq(schema.workspaceMember.role, "owner"),
      ),
    );
  if (!membership) throw new Error("Sign-up did not create a Workspace.");
  return membership.workspaceId;
}

describe("Workspace limits", () => {
  function configured(members: number, pending: number) {
    const env = authEnvSchema(false).parse({
      CORE_URL: "http://localhost:3000",
      REFREF_TEAM_MEMBER_LIMIT: String(members),
      REFREF_PENDING_INVITE_LIMIT: String(pending),
    });
    return getAuth(authConfigFromEnv(env, { db, schema, sendEmail: testEmailSender }));
  }

  it("teamScope: counts the owner at acceptance and keeps member 101 reachable after lowering the limit", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const users = await db.insert(schema.user).values(Array.from({ length: 98 }, () => ({
      name: "Team member", email: nextEmail(), emailVerified: true,
    }))).returning({ id: schema.user.id });
    await db.insert(schema.workspaceMember).values(users.map(({ id }) => ({
      workspaceId: organizationId, userId: id, role: "member",
    })));
    const invite = (instance: Auth, email: string) => instance.api.createInvitation({
      headers: owner.headers, body: { organizationId, email, role: "member" },
    });
    const first = await signUp();
    const last = await signUp();
    const a = await invite(auth, first.email);
    const b = await invite(auth, last.email);
    await auth.api.acceptInvitation({ headers: first.headers, body: { invitationId: a.id } });
    const accept = { headers: last.headers, body: { invitationId: b.id } };
    await expect(auth.api.acceptInvitation(accept)).rejects.toMatchObject({
      statusCode: 403, body: { code: "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED" },
    });
    const raised = configured(101, 1);
    await expect(invite(raised, nextEmail())).rejects.toMatchObject({
      statusCode: 403, body: { code: "INVITATION_LIMIT_REACHED" },
    });
    await raised.api.acceptInvitation(accept);
    const extra = await signUp();
    const c = await invite(raised, extra.email);
    await expect(raised.api.acceptInvitation({ headers: extra.headers, body: { invitationId: c.id } }))
      .rejects.toMatchObject({ statusCode: 403, body: { code: "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED" } });

    const lowered = configured(2, 7);
    const full = await lowered.api.getFullOrganization({
      headers: owner.headers, query: { organizationId, membersLimit: 3 },
    });
    expect(full?.members).toHaveLength(3);
    const page = (offset: number) => lowered.api.listMembers({
      headers: owner.headers, query: { organizationId, sortBy: "id", sortDirection: "asc", limit: 100, offset },
    });
    const firstPage = await page(0);
    const tail = await page(100);
    expect(tail.members).toHaveLength(1);
    expect([...firstPage.members, ...tail.members].map(row => row.userId).sort())
      .toEqual([owner.userId, ...users.map(row => row.id), first.userId, last.userId].sort());
  });

  it("inviteLifecycle: counts only live pending invitations above 100 and frees a slot on cancellation", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    await db.insert(schema.invitation).values(Array.from({ length: 200 }, (_, i) => ({
      organizationId, inviterId: owner.userId, email: nextEmail(), role: "member", status: "pending",
      expiresAt: new Date(Date.now() + (i < 101 ? -86_400_000 : 86_400_000)),
    })));
    const invite = (instance: Auth, email: string, resend = false) => instance.api.createInvitation({
      headers: owner.headers, body: { organizationId, email, role: "member", resend },
    });
    const target = await signUp();
    const hundred = await invite(auth, target.email);
    const blocked = { statusCode: 403, body: { code: "INVITATION_LIMIT_REACHED" } };
    const next = nextEmail();
    await expect(invite(auth, next)).rejects.toMatchObject(blocked);
    const raised = configured(1, 101);
    await invite(raised, next);
    const overflow = nextEmail();
    await expect(invite(raised, overflow)).rejects.toMatchObject(blocked);
    expect((await invite(raised, target.email, true)).id).toBe(hundred.id);
    await expect(raised.api.acceptInvitation({ headers: target.headers, body: { invitationId: hundred.id } }))
      .rejects.toMatchObject({ statusCode: 403, body: { code: "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED" } });
    await raised.api.cancelInvitation({ headers: owner.headers, body: { invitationId: hundred.id } });
    expect((await invite(raised, overflow)).email).toBe(overflow);
    const other = await ownedWorkspaceId(target.userId);
    expect((await raised.api.createInvitation({
      headers: target.headers, body: { organizationId: other, email: nextEmail(), role: "member" },
    })).organizationId).toBe(other);
    await raised.drainMail();
  });
});

describe("Workspace slugs", () => {
  it("does not grant a Workspace to a portal password registration or repair one after verification", async () => {
    const email = nextEmail();
    const server = createAuth({ appURL: webappURL });
    const response = await post(server, "/sign-up/email", { email, password, name: "Partner",
      callbackURL: `${webappURL}/participant-portal/join/paid_1` });
    expect(response.status).toBe(200);
    const { user } = await response.json() as { user: { id: string } };
    expect(await memberships(user.id)).toEqual([]);
    await server.drainMail();
    await verifyEmail(email, server);
    expect((await signIn(email, server)).ok).toBe(true);
    expect(await memberships(user.id)).toEqual([]);
    expect(await memberships((await signUp()).userId)).toEqual([{ workspaceId: expect.any(String), role: "owner" }]);
  });
  it("accepts a former reserved segment, since no URL uses the slug", async () => {
    const owner = await signUp();
    const created = await auth.api.createOrganization({
      headers: owner.headers,
      body: { name: "Settings", slug: `settings-${sequence}` },
    });
    expect(created.slug).toBe(`settings-${sequence}`);
  });

  it("refuses a slug with other characters", async () => {
    const { headers } = await signUp();
    for (const slug of ["Settings", "a/b"])
      await expect(
        auth.api.createOrganization({ headers, body: { name: "Slug", slug } }),
      ).rejects.toThrow("A Workspace slug uses lowercase letters");
  });

  it("keeps the slug once the Workspace exists, and still renames it", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    await expect(
      auth.api.updateOrganization({
        headers: owner.headers,
        body: { organizationId, data: { slug: "another-url" } },
      }),
    ).rejects.toThrow("A Workspace slug does not change after creation.");
    await expect(
      auth.api.updateOrganization({
        headers: owner.headers,
        body: { organizationId, data: { name: "Renamed" } },
      }),
    ).resolves.toMatchObject({ name: "Renamed" });
  });
});

describe("Personal Workspace", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    logs.length = 0;
  });

  it("creates the Workspace and its owner through the Organization API", async () => {
    const createOrganization = vi.spyOn(auth.api, "createOrganization");
    const owner = await signUp();

    const name = `${owner.name}'s Workspace`;
    // The session hook at sign-up finds the membership and creates nothing.
    expect(createOrganization).toHaveBeenCalledExactlyOnceWith({
      body: {
        name,
        // The slug reads as the user's name.
        slug: expect.stringMatching(
          new RegExp(`^${readableWorkspaceSlug(owner.name, "")}[a-z0-9]{4}$`),
        ) as unknown,
        userId: owner.userId,
      },
    });
    const workspaceId = await ownedWorkspaceId(owner.userId);
    const workspace = await db.query.workspace.findFirst({
      where: eq(schema.workspace.id, workspaceId),
    });
    expect(workspace?.name).toBe(name);
    const members = await db
      .select({
        userId: schema.workspaceMember.userId,
        role: schema.workspaceMember.role,
      })
      .from(schema.workspaceMember)
      .where(eq(schema.workspaceMember.workspaceId, workspaceId));
    expect(members).toEqual([{ userId: owner.userId, role: "owner" }]);
    // The sign-up session does not select the new Workspace.
    const session = await auth.api.getSession({ headers: owner.headers });
    expect(session?.session.activeOrganizationId).toBeNull();
  });

  it("gives an invited user a personal Workspace, and the inviting one after acceptance", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const email = nextEmail();
    const invitation = await auth.api.createInvitation({
      body: { email, role: "member", organizationId },
      headers: owner.headers,
    });

    const invitee = await signUp(email);
    const personalId = await ownedWorkspaceId(invitee.userId);
    await auth.api.acceptInvitation({
      body: { invitationId: invitation.id },
      headers: invitee.headers,
    });

    expect(personalId).not.toBe(organizationId);
    const rows = await memberships(invitee.userId);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { workspaceId: personalId, role: "owner" },
        { workspaceId: organizationId, role: "member" },
      ]),
    );
    const session = await auth.api.getSession({ headers: invitee.headers });
    expect(session?.session.activeOrganizationId).toBe(organizationId);
  });

  it("gives a user with no membership a new Workspace at the next session creation", async () => {
    const user = await signUp();
    const first = await ownedWorkspaceId(user.userId);
    // The user leaves. The first Workspace and its unique slug stay, so
    // the new Workspace needs a slug that does not repeat.
    await db
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.userId, user.userId));

    const response = await signIn(user.email);

    expect(response.ok).toBe(true);
    expect(await ownedWorkspaceId(user.userId)).not.toBe(first);
  });

  it("fails the sign-up with a plain 500, and the next session creation repairs the user", async () => {
    const failure = new Error("do-not-log private@example.test token=private");
    vi.spyOn(auth.api, "createOrganization").mockRejectedValueOnce(failure);
    const email = nextEmail();
    const body = { email, password, name: "Failed Sign-up" };

    // better-call's fallback logger writes directly to stderr, outside the
    // configured logger. Assert on the bytes sent to the process too.
    const writes: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(Buffer.from(chunk).toString());
      return true;
    });
    const signUpResponse = await post(auth, "/sign-up/email", body).finally(() => stderr.mockRestore());
    expect(writes.join("")).not.toMatch(/do-not-log|private@example\.test|token=/);
    expect(signUpResponse.status).toBe(500);
    expect(await signUpResponse.text()).toBe("");
    expect(signUpResponse.headers.getSetCookie()).toEqual([]);
    const user = await db.query.user.findFirst({
      where: eq(schema.user.email, email),
    });
    if (!user) throw new Error("Sign-up did not keep the user row.");
    expect(await memberships(user.id)).toEqual([]);
    expect(logs).toContainEqual({
      message: "Failed to create a personal Workspace at sign-up",
      meta: { userId: user.id },
    });
    expect(JSON.stringify(logs)).not.toMatch(/do-not-log|private@example\.test|token=/);

    // A second sign-up finds the user. A sign-in asks for the verification
    // and sends the mail again; its link signs in and repairs the user.
    // With required verification, Better Auth answers a sign-up of a known
    // address as a new one, so it does not tell which addresses exist.
    const retry = await post(auth, "/sign-up/email", body);
    expect(retry.status).toBe(200);
    expect(retry.headers.getSetCookie()).toEqual([]);
    expect((await signIn(email)).status).toBe(403);
    await verifyEmail(email);
    expect(await memberships(user.id)).toEqual([
      {
        workspaceId: expect.stringMatching(prefixedId("ws")) as unknown,
        role: "owner",
      },
    ]);
  });

  it("signs the user in when the repair fails", async () => {
    const user = await signUp();
    await db
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.userId, user.userId));
    vi.spyOn(auth.api, "createOrganization").mockRejectedValueOnce(
      new Error("repair failed"),
    );

    const response = await signIn(user.email);

    expect(response.ok).toBe(true);
    expect(response.headers.get("set-cookie")).toContain(
      "refref.session_token=",
    );
    expect(await memberships(user.userId)).toEqual([]);
    expect(logs).toContainEqual({
      message: "Failed to repair the personal Workspace at session creation",
      meta: { userId: user.userId },
    });
  });

  it("repairs a signed-in user without a Workspace when the Console lists the Workspaces", async () => {
    // A failed repair at sign-in leaves a session without a Workspace.
    const user = await signUp();
    await db
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.userId, user.userId));
    const { baseURL } = await auth.$context;

    const response = await auth.handler(
      new Request(`${baseURL}/organization/list`, { headers: user.headers }),
    );

    expect(response.ok).toBe(true);
    const listed = (await response.json()) as { id: string }[];
    expect(listed).toHaveLength(1);
    expect(await memberships(user.userId)).toEqual([
      { workspaceId: listed[0]?.id, role: "owner" },
    ]);
  });

  it("creates the Workspaces of more concurrent sign-ups than pooled connections", async () => {
    // The test pool has 4 connections. A creation holds one for the lock and
    // needs another for its writes. Without one creation at a time in each
    // process, the sign-ups wait forever.
    const users = await Promise.all(Array.from({ length: 8 }, () => signUp()));
    for (const user of users)
      expect(await memberships(user.userId)).toHaveLength(1);
  }, 10_000);

  it("creates one Workspace when two processes create sessions at once", async () => {
    const other = createAuth();
    const user = await signUp();
    await db
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.userId, user.userId));
    // Each creation waits first. Without the lock, both sessions pass the
    // membership check before either one writes.
    const creations = [auth, other].map((instance) => {
      const create = instance.api.createOrganization;
      return vi
        .spyOn(instance.api, "createOrganization")
        .mockImplementation(async (input) => {
          await sleep(200);
          return create(input);
        });
    });

    const responses = await Promise.all([
      signIn(user.email, auth),
      signIn(user.email, other),
    ]);

    for (const response of responses) expect(response.ok).toBe(true);
    const calls = creations.reduce(
      (total, spy) => total + spy.mock.calls.length,
      0,
    );
    expect(calls).toBe(1);
    expect(await memberships(user.userId)).toHaveLength(1);
  });
});

describe("getAuth options", () => {
  let configured: Auth;

  beforeAll(() => {
    configured = createAuth({ baseURL: coreURL });
  });

  it("trusts the configured app origins and the base URL, and no other origin", async () => {
    const context = await configured.$context;
    for (const url of [
      `${webappURL}/acme/programs`,
      `${authAppURL}/sign-in`,
      `${coreURL}/api/auth/get-session`,
    ])
      expect(context.isTrustedOrigin(url), url).toBe(true);
    expect(context.isTrustedOrigin("https://other.example.test/")).toBe(false);
  });

  it("sets SameSite=None and Secure on every cookie, also for an http base URL", async () => {
    // Better Auth adds Secure by itself only for an HTTPS base URL.
    const instance = createAuth({ cookieSameSite: "none" });
    const email = nextEmail();
    await post(instance, "/sign-up/email", {
      email,
      password,
      name: "Cross-site",
    });
    await instance.drainMail();
    const response = await openVerificationLink(
      instance,
      newestEmail(email).link,
    );

    expect(response.ok).toBe(true);
    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/; SameSite=None(;|$)/);
      expect(cookie).toMatch(/; Secure(;|$)/);
    }
  });

  it("keeps the Better Auth cookie attributes by default", async () => {
    const email = nextEmail();
    await post(auth, "/sign-up/email", {
      email,
      password,
      name: "Default cookies",
    });
    await auth.drainMail();
    const response = await openVerificationLink(auth, newestEmail(email).link);

    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/; SameSite=Lax(;|$)/);
      expect(cookie).not.toMatch(/; Secure(;|$)/);
    }
  });

  it("builds the invitation link on the link base URL", async () => {
    const owner = await signUp(nextEmail(), configured, authAppURL);
    const organizationId = await ownedWorkspaceId(owner.userId);

    const invitedEmail = nextEmail();
    // Better Auth reads the clock separately for expiresAt and createdAt.
    vi.useFakeTimers({ toFake: ["Date"] });
    const invitation = await configured.api.createInvitation({
      body: { email: invitedEmail, role: "member", organizationId },
      headers: owner.headers,
    }).finally(() => vi.useRealTimers());
    await configured.drainMail();
    // The invitation page fills in the invited email and locks it.
    const inviteLink = `${authAppURL}/accept-invitation/${invitation.id}#email=${encodeURIComponent(invitedEmail)}`;
    expect(new URL(inviteLink).search).toBe("");
    expect(sentEmails.at(-1)?.html).toContain(inviteLink);
    expect(sentEmails.at(-1)?.link).toBe(inviteLink);
    // The mail names the Workspace and the expiry that Better Auth sets.
    const [workspace] = await db
      .select({ name: schema.workspace.name })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, organizationId));
    expect(sentEmails.at(-1)?.subject).toBe(
      `Join ${workspace?.name} on RefRef`,
    );
    const [persisted] = await db.select().from(schema.invitation)
      .where(eq(schema.invitation.id, invitation.id));
    if (!persisted) throw new Error("Missing invitation");
    const lifetime = persisted.expiresAt.getTime() - persisted.createdAt.getTime();
    expect(lifetime).toBe(48 * 60 * 60 * 1000);
    expect(sentEmails.at(-1)?.html).toContain("expires in 48 hours");
    const previous = sentEmails.at(-1);
    await configured.api.createInvitation({
      body: { email: invitedEmail, role: "member", organizationId, resend: true },
      headers: owner.headers,
    });
    await configured.drainMail();
    expect(sentEmails.at(-1)).not.toBe(previous);
    expect(sentEmails.at(-1)?.to).toBe(invitedEmail);
    expect(sentEmails.at(-1)?.html).toContain("as a member");
  });

  // The link of the last mail to `email` that opens `page` of the auth app.
  const linkTo = (email: string, page: string) => {
    const link = new URL(newestEmail(email).link);
    expect(link.origin + link.pathname).toBe(`${authAppURL}/${page}`);
    return link;
  };

  it("rejects unsafe callbacks before delivery and retains one target through reset", async () => {
    const { email } = await signUp(nextEmail(), configured, authAppURL);
    const before = sentEmails.length;
    for (const redirectTo of [`${authAppURL}/sign-out`, `${authAppURL}/reset-password?redirectTo=https://other.test`,
        `${authAppURL}/reset-password?token=bad`, `${webappURL}/reset-password`]) {
      const denied = await post(configured, "/request-password-reset", { email, redirectTo }, authAppURL);
      expect(denied.status).toBe(400);
    }
    expect(sentEmails).toHaveLength(before);
    const link = `${webappURL}/work/page?tab=events&app=test#state`;
    const response = await post(configured, "/request-password-reset", {
      email, redirectTo: `${authAppURL}/reset-password?redirectTo=${encodeURIComponent(link)}`,
    }, authAppURL);
    expect(response.ok).toBe(true);
    await configured.drainMail();
    const reset = linkTo(email, "reset-password");
    expect(reset.searchParams.getAll("redirectTo")).toEqual([link]);
    expect(reset.searchParams.get("token")).toBeTruthy();
  });
  it("sends a password reset link of the auth app, and its token sets the new password", async () => {
    const user = await signUp(nextEmail(), configured, authAppURL);

    const requested = await post(
      configured,
      "/request-password-reset",
      { email: user.email, redirectTo: `${authAppURL}/reset-password` },
      authAppURL,
    );

    expect(requested.ok).toBe(true);
    await configured.drainMail();
    const token = linkTo(user.email, "reset-password").searchParams.get(
      "token",
    );
    expect(token).toBeTruthy();
    const newPassword = "another-horse-battery-staple";
    const reset = await post(
      configured,
      "/reset-password",
      { newPassword, token },
      authAppURL,
    );
    expect(reset.ok).toBe(true);
    const signedIn = await post(
      configured,
      "/sign-in/email",
      { email: user.email, password: newPassword },
      authAppURL,
    );
    expect(signedIn.ok).toBe(true);
  });

  it("sends a change-email verification link of the auth app, and its token changes the email", async () => {
    const user = await signUp(nextEmail(), configured, authAppURL);
    const newEmail = nextEmail();
    const workspaceId = await ownedWorkspaceId(user.userId);
    const profile = `${webappURL}/settings/account/profile`;
    const denied = await post(configured, "/change-email", {
      newEmail, callbackURL: `${authAppURL}/settings/account/profile`,
    }, webappURL, { cookie: user.headers.get("cookie") ?? "" });
    expect(denied.status).toBe(400);
    const requested = await post(
      configured,
      "/change-email",
      { newEmail, callbackURL: profile },
      webappURL,
      { cookie: user.headers.get("cookie") ?? "" },
    );

    expect(requested.ok).toBe(true);
    await configured.drainMail();
    expect(await db.query.user.findFirst({ where: eq(schema.user.id, user.userId) }))
      .toMatchObject({ email: user.email, emailVerified: true });
    const link = linkTo(newEmail, "verify-email");
    expect(link.searchParams.getAll("callbackURL")).toEqual([profile]);
    const verified = await openVerificationLink(configured, link.href);
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ status: true });
    const stored = await db.query.user.findFirst({ where: eq(schema.user.id, user.userId) });
    expect(stored).toMatchObject({ email: newEmail, emailVerified: true });
    expect(await ownedWorkspaceId(user.userId)).toBe(workspaceId);
    expect(await memberships(user.userId)).toEqual([{ workspaceId, role: "owner" }]);
  });

  it("keeps password reset off without password sign-in", async () => {
    const passwordOff = createAuth({
      baseURL: coreURL,
      enablePasswordAuth: false,
    });
    const user = await signUp();
    const mails = sentEmails.length;

    const reset = await post(
      passwordOff,
      "/request-password-reset",
      { email: user.email, redirectTo: `${authAppURL}/reset-password` },
      authAppURL,
    );

    expect(reset.status).toBe(400);
    expect(await reset.json()).toMatchObject({
      code: "RESET_PASSWORD_DISABLED",
    });
    await passwordOff.drainMail();
    expect(sentEmails).toHaveLength(mails);
  });

  it("sends a failed social sign-in to the callback page of the auth app", async () => {
    const response = await configured.handler(
      new Request(
        `${coreURL}/api/auth/callback/google?state=unknown-state&code=x`,
      ),
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(`${authAppURL}/callback`);
    expect(location.searchParams.get("error")).toBeTruthy();
  });
});

describe("Serialized Workspace ownership", () => {
  it("keeps exactly one owner when the other owner leaves concurrently with demotion", async () => {
    const owner = await signUp(), peer = await signUp();
    const workspaceId = await ownedWorkspaceId(owner.userId);
    await auth.api.addMember({ body: { userId: peer.userId, organizationId: workspaceId, role: "owner" } });
    const [target] = await db.select({ id: schema.workspaceMember.id }).from(schema.workspaceMember)
      .where(and(eq(schema.workspaceMember.workspaceId, workspaceId), eq(schema.workspaceMember.userId, peer.userId)));
    const [leave, demote] = await Promise.all([
      auth.leaveWorkspace(owner.userId, workspaceId),
      auth.editWorkspaceMember(peer.userId, workspaceId, target!.id, "member"),
    ]);
    expect([leave.status, demote].sort()).toEqual(leave.status === "left"
      ? ["last_owner", "left"] : ["changed", "last_owner"]);
    expect(await db.$count(schema.workspaceMember, and(eq(schema.workspaceMember.workspaceId, workspaceId),
      eq(schema.workspaceMember.role, "owner")))).toBe(1);
  });

  it("uses current scope and role for every edit, including stale admin requests", async () => {
    const owner = await signUp(), peer = await signUp();
    const workspaceId = await ownedWorkspaceId(owner.userId);
    await auth.api.addMember({ body: { userId: peer.userId, organizationId: workspaceId, role: "admin" } });
    const members = await db.select().from(schema.workspaceMember).where(eq(schema.workspaceMember.workspaceId, workspaceId));
    const adminId = members.find(row => row.userId === peer.userId)!.id;
    const ownerId = members.find(row => row.userId === owner.userId)!.id;
    expect(await auth.editWorkspaceMember(peer.userId, workspaceId, ownerId, null)).toBe("forbidden");
    expect(await auth.editWorkspaceMember(peer.userId, workspaceId, adminId, "owner")).toBe("forbidden");
    expect(await auth.editWorkspaceMember(peer.userId, await ownedWorkspaceId(peer.userId), adminId, null)).toBe("not_member");
    expect(await auth.editWorkspaceMember(owner.userId, workspaceId, adminId, "member")).toBe("changed");
    expect(await auth.editWorkspaceMember(peer.userId, workspaceId, adminId, "admin")).toBe("forbidden");
    await auth.api.setActiveOrganization({ body: { organizationId: workspaceId }, headers: peer.headers });
    expect(await auth.editWorkspaceMember(owner.userId, workspaceId, adminId, null)).toBe("changed");
    const current = await auth.api.getSession({ headers: peer.headers });
    expect(current?.session.activeOrganizationId).toBe(await ownedWorkspaceId(peer.userId));
    expect(await memberships(owner.userId)).toEqual([{ workspaceId, role: "owner" }]);
  });
});
describe("Workspace deletion", () => {
  it("rejects deleteOrganization and keeps the members and the active Workspace", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const member = await signUp();
    await auth.api.addMember({
      body: { userId: member.userId, organizationId, role: "member" },
    });
    await auth.api.setActiveOrganization({
      body: { organizationId },
      headers: owner.headers,
    });

    await expect(
      auth.api.deleteOrganization({
        body: { organizationId },
        headers: owner.headers,
      }),
    ).rejects.toMatchObject({
      body: { code: "ORGANIZATION_DELETION_DISABLED" },
    });

    const members = await db
      .select({ userId: schema.workspaceMember.userId })
      .from(schema.workspaceMember)
      .where(eq(schema.workspaceMember.workspaceId, organizationId));
    expect(members.map((row) => row.userId).sort()).toEqual(
      [owner.userId, member.userId].sort(),
    );
    const session = await auth.api.getSession({ headers: owner.headers });
    expect(session?.session.activeOrganizationId).toBe(organizationId);
  });
});

describe("Last-used Workspace", () => {
  const lastUsed = async (headers: Headers) =>
    (await auth.api.getSession({ headers }))?.user.lastActiveOrganizationId;
  const setActive = (headers: Headers, organizationId: string | null) =>
    post(auth, "/organization/set-active", { organizationId }, undefined, {
      cookie: headers.get("cookie") ?? "",
    });

  it("records each switch in the session user, also for a new session", async () => {
    const user = await signUp();
    const personalId = await ownedWorkspaceId(user.userId);
    const other = await signUp();
    const otherId = await ownedWorkspaceId(other.userId);
    await auth.api.addMember({
      body: { userId: user.userId, organizationId: otherId, role: "member" },
    });
    // Sign-up makes no Workspace active.
    expect(await lastUsed(user.headers)).toBeNull();

    expect((await setActive(user.headers, otherId)).status).toBe(200);
    expect(await lastUsed(user.headers)).toBe(otherId);
    expect((await setActive(user.headers, personalId)).status).toBe(200);
    expect(await lastUsed(user.headers)).toBe(personalId);

    // The field is on the user: a new session has no active Workspace
    // and carries the last-used one.
    const signedIn = await signIn(user.email);
    const cookie = signedIn.headers.get("set-cookie")?.split(";")[0] ?? "";
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    expect(session?.session.activeOrganizationId).toBeNull();
    expect(session?.user.lastActiveOrganizationId).toBe(personalId);
  });

  it("records the inviting Workspace when an invitation is accepted", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const invitee = await signUp();
    const invitation = await auth.api.createInvitation({
      body: { email: invitee.email, role: "member", organizationId },
      headers: owner.headers,
    });

    await auth.api.acceptInvitation({
      body: { invitationId: invitation.id },
      headers: invitee.headers,
    });

    expect(await lastUsed(invitee.headers)).toBe(organizationId);
  });

  it("records a Workspace that the user creates with a session", async () => {
    const user = await signUp();

    const response = await post(
      auth,
      "/organization/create",
      {
        name: "Second",
        slug: `second-${user.userId.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      },
      undefined,
      { cookie: user.headers.get("cookie") ?? "" },
    );

    expect(response.status).toBe(200);
    const { id } = (await response.json()) as { id: string };
    expect(await lastUsed(user.headers)).toBe(id);
  });

  it("keeps the last-used Workspace after a refused switch or a cleared active Workspace", async () => {
    const user = await signUp();
    const personalId = await ownedWorkspaceId(user.userId);
    const outsider = await signUp();
    const foreignId = await ownedWorkspaceId(outsider.userId);
    await setActive(user.headers, personalId);

    expect((await setActive(user.headers, foreignId)).status).toBe(403);
    expect(await lastUsed(user.headers)).toBe(personalId);
    await setActive(user.headers, personalId);
    expect((await setActive(user.headers, null)).status).toBe(200);
    const session = await auth.api.getSession({ headers: user.headers });
    expect(session?.session.activeOrganizationId).toBeNull();
    expect(session?.user.lastActiveOrganizationId).toBe(personalId);
  });

  it("refuses the field from the client at sign-up and in update-user", async () => {
    const user = await signUp();
    const organizationId = await ownedWorkspaceId(user.userId);

    const signUpResponse = await post(auth, "/sign-up/email", {
      email: nextEmail(),
      password,
      name: "Chooses a field",
      lastActiveOrganizationId: organizationId,
    });
    const update = await post(
      auth,
      "/update-user",
      { lastActiveOrganizationId: organizationId },
      undefined,
      { cookie: user.headers.get("cookie") ?? "" },
    );

    for (const response of [signUpResponse, update]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: "FIELD_NOT_ALLOWED",
      });
    }
    expect(await lastUsed(user.headers)).toBeNull();
  });
});

describe("methodMatrix: native magic links", () => {
  const instance = (closed = false) => createAuth({
    enableMagicLinkAuth: true, enablePasswordAuth: false, disableSignUp: closed,
    appURL: webappURL, baseURL: coreURL, alwaysCheckOrigin: true,
  });
  const send = async (server: Auth, email: string, callbackURL = `${webappURL}/projects`) => {
    const response = await post(server, "/sign-in/magic-link", { email, callbackURL }, authAppURL);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: true });
    await server.drainMail();
    const link = new URL(newestEmail(email).link);
    expect(link.origin + link.pathname).toBe(`${coreURL}/api/auth/magic-link/verify`);
    expect(link.searchParams.get("callbackURL")).toBe(callbackURL);
    expect(link.searchParams.get("token")).toBeTruthy();
    return link;
  };
  const verify = (server: Auth, url: URL) => server.handler(new Request(url));
  const session = (response: Response) => response.headers.getSetCookie().some(c => /session_token=[^;]+/.test(c));

  it("does not register the disabled plugin or deliver on unchecked redirects", async () => {
    const email = nextEmail();
    const enabled = instance();
    for (const server of [auth, enabled]) {
      const attempt = await post(server, "/sign-in/magic-link", {
        email, callbackURL: server === auth ? webappURL : "https://unrelated.example.test/",
      }, authAppURL);
      expect(attempt.ok).toBe(false);
      await server.drainMail();
    }
    expect(sentEmails.some(message => message.to === email)).toBe(false);
  });

  it("uses hashed verification records, rejects a bad return before consumption and permits just one session", async () => {
    const email = nextEmail();
    const first = instance();
    const second = instance();
    const link = await send(first, email);
    const records = (await db.select().from(schema.verification)).filter(row => row.value.includes(email));
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain(link.searchParams.get("token")!);
    expect(JSON.stringify(logs)).not.toContain(link.searchParams.get("token")!);
    const invalid = new URL(link);
    invalid.searchParams.append("callbackURL", `${webappURL}/elsewhere`);
    expect((await verify(second, invalid)).status).toBe(400);
    const results = await Promise.all([verify(first, link), verify(second, link)]);
    expect(results.filter(session)).toHaveLength(1);
    expect(results.find(session)?.headers.get("location")).toBe(`${webappURL}/projects`);
    expect(session(await verify(first, link))).toBe(false);
    expect(await db.select().from(schema.user).where(eq(schema.user.email, email))).toMatchObject([{ emailVerified: true }]);
  });

  it("normalizes all magic callbacks before delivery and uses the cleaned destination for a new user", async () => {
    const user = nextEmail();
    const server = instance();
    const invite = `/accept-invitation/invite_123?email=${encodeURIComponent(user)}`;
    const sent = await post(server, "/sign-in/magic-link", {
      email: user, callbackURL: "/callback", newUserCallbackURL: invite, errorCallbackURL: invite,
    }, authAppURL);
    expect(sent.status).toBe(200);
    await server.drainMail();
    const link = new URL(newestEmail(user).link);
    const clean = `${authAppURL}/accept-invitation/invite_123`;
    expect(link.searchParams.get("callbackURL")).toBe(`${authAppURL}/callback`);
    for (const key of ["newUserCallbackURL", "errorCallbackURL"]) expect(link.searchParams.get(key)).toBe(clean);
    const accepted = await verify(server, link);
    expect(session(accepted)).toBe(true);
    expect(accepted.headers.get("location")).toBe(clean);
    const replay = await verify(server, link);
    const rejected = new URL(replay.headers.get("location")!);
    expect(rejected.origin + rejected.pathname).toBe(clean);
    expect(rejected.searchParams.has("email")).toBe(false);
    expect(session(replay)).toBe(false);
  });
  it("keeps a portal signup without a personal Workspace through list, login and leaving a team", async () => {
    const email = nextEmail();
    const server = instance();
    const portal = `${webappURL}/participant-portal/join/signup_1`;
    const response = await verify(server, await send(server, email, portal));
    expect(response.headers.get("location")).toBe(portal);
    expect(session(response)).toBe(true);
    const [user] = await db.select().from(schema.user).where(eq(schema.user.email, email));
    const id = user!.id;
    expect(await memberships(id)).toEqual([]);
    const other = instance();
    const again = await verify(other, await send(other, email));
    const headers = { cookie: again.headers.getSetCookie().map(c => c.split(";")[0]).join("; ") };
    const { baseURL } = await other.$context;
    const list = () => other.handler(new Request(`${baseURL}/organization/list`, { headers }));
    expect(await (await list()).json()).toEqual([]);
    expect((await post(other, "/organization/create", { name: "Blocked", slug: "blocked-portal" }, authAppURL, headers)).status).toBe(403);
    const owner = await signUp();
    const workspaceId = await ownedWorkspaceId(owner.userId);
    await db.insert(schema.workspaceMember).values({ workspaceId, userId: id, role: "member" });
    expect(await other.leaveWorkspace(id, workspaceId)).toEqual({ status: "left", workspaceId: null });
    expect(await (await list()).json()).toEqual([]);
    await Promise.all([other.enablePersonalWorkspace(id), server.enablePersonalWorkspace(id)]);
    expect(await memberships(id)).toEqual([{ workspaceId: expect.any(String), role: "owner" }]);
    expect((await memberships(id))[0]!.workspaceId).not.toBe(workspaceId);
  });
  it.each(["banned", "service"])("does not establish a magic session for a %s account", async state => {
    const known = await signUp();
    const server = instance();
    const url = await send(server, known.email);
    const before = await db.$count(schema.session, eq(schema.session.userId, known.userId));
    await db.insert(partnerSchema.accountState).values({ userId: known.userId,
      banned: state === "banned", service: state === "service", banExpires: new Date(0) });
    const result = await verify(server, url);
    expect(session(result)).toBe(false);
    expect(await db.$count(schema.session, eq(schema.session.userId, known.userId))).toBe(before);
  });
  it("rejects expired links across instances without creating the account", async () => {
    const email = nextEmail();
    const link = await send(instance(), email);
    const [pending] = (await db.select().from(schema.verification)).filter(row => row.value.includes(email));
    await db.update(schema.verification).set({ expiresAt: new Date(0) }).where(eq(schema.verification.id, pending!.id));
    expect(session(await verify(instance(), link))).toBe(false);
    expect(await db.select().from(schema.user).where(eq(schema.user.email, email))).toEqual([]);
  });

  it("makes the same mail request on a closed server, but signs in only existing users", async () => {
    const known = await signUp();
    const unknown = nextEmail();
    const closed = instance(true);
    const denied = await verify(closed, await send(closed, unknown));
    expect(session(denied)).toBe(false);
    expect(await db.select().from(schema.user).where(eq(schema.user.email, unknown))).toEqual([]);
    const login = await verify(closed, await send(closed, known.email));
    expect(session(login)).toBe(true);
    expect((await post(closed, "/sign-in/email", { email: known.email, password }, authAppURL)).ok).toBe(false);
  });
});
it("keeps existing users signed in and blocks registration on a closed server", async () => {
  const existing = await signUp();
  const closed = createAuth({ disableSignUp: true });
  const email = nextEmail();
  const response = await post(closed, "/sign-up/email", { email, password, name: "New" });
  expect(response.status).toBe(400);
  expect(await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, email))).toEqual([]);
  expect((await signIn(existing.email, closed)).status).toBe(200);
});
describe("Workspace-owned API keys", () => {
  it("lets the owner create, list, verify, and revoke a Workspace key", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);

    const created = await auth.api.createApiKey({
      body: { organizationId, name: "ci", configId: "live" },
      headers: owner.headers,
    });
    expect(created.referenceId).toBe(organizationId);

    const verified = await auth.api.verifyApiKey({
      body: { key: created.key },
    });
    expect(verified.valid).toBe(true);
    expect(verified.key?.referenceId).toBe(organizationId);

    const listed = await auth.api.listApiKeys({
      query: { organizationId },
      headers: owner.headers,
    });
    expect(listed.apiKeys.map((key) => key.id)).toEqual([created.id]);

    await auth.api.deleteApiKey({
      body: { keyId: created.id, configId: created.configId },
      headers: owner.headers,
    });
    const revoked = await auth.api.verifyApiKey({
      body: { key: created.key },
    });
    expect(revoked.valid).toBe(false);
  });

  it.each([30, 90, 180, 365, 730])("honors a %i-day key on every replica until expiry or revocation", async (days) => {
    const replica = createAuth();
    const { userId, headers } = await signUp();
    const organizationId = await ownedWorkspaceId(userId);
    for (const configId of ["sandbox", "live"] as const) {
      const start = Date.now();
      const created = await auth.api.createApiKey({
        body: { organizationId, configId, name: "external service", expiresIn: days * 86_400 },
        headers,
      });
      const issuedBy = Date.now();
      const [stored] = await db.select({ expiresAt: schema.apikey.expiresAt }).from(schema.apikey)
        .where(eq(schema.apikey.id, created.id));
      expect(stored?.expiresAt?.getTime()).toBeGreaterThanOrEqual(start + days * 86_400_000);
      expect(stored?.expiresAt?.getTime()).toBeLessThanOrEqual(issuedBy + days * 86_400_000);
      expect(created.expiresAt?.getTime()).toBe(stored?.expiresAt?.getTime());
      const body = { key: created.key };
      expect(await replica.api.verifyApiKey({ body })).toMatchObject({ valid: true, key: { referenceId: organizationId, configId } });
      if (configId === "sandbox") {
        await db.update(schema.apikey).set({ expiresAt: new Date(Date.now() - 1) })
          .where(eq(schema.apikey.id, created.id));
      } else {
        await auth.api.deleteApiKey({ body: { keyId: created.id, configId }, headers });
      }
      for (const server of [auth, replica]) {
        expect((await server.api.verifyApiKey({ body })).valid).toBe(false);
      }
    }
  });
  it("verifies one key more than 10 times without a per-key rate limit", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const created = await auth.api.createApiKey({
      body: { organizationId, name: "busy", configId: "sandbox" },
      headers: owner.headers,
    });

    // Better Auth's default per-key limit allows 10 requests a day.
    for (let request = 1; request <= 12; request += 1) {
      const verified = await auth.api.verifyApiKey({
        body: { key: created.key },
      });
      expect(verified, `request ${request}`).toMatchObject({ valid: true });
    }
  });

  it("allows admins and rejects members and non-members", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const admin = await signUp();
    const member = await signUp();
    const outsider = await signUp();
    await auth.api.addMember({
      body: { userId: admin.userId, organizationId, role: "admin" },
    });
    await auth.api.addMember({
      body: { userId: member.userId, organizationId, role: "member" },
    });

    const adminKey = await auth.api.createApiKey({
      body: { organizationId, name: "admin", configId: "live" },
      headers: admin.headers,
    });
    expect(adminKey.referenceId).toBe(organizationId);

    for (const caller of [member, outsider]) {
      await expect(
        auth.api.createApiKey({
          body: { organizationId, name: "denied", configId: "live" },
          headers: caller.headers,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        auth.api.listApiKeys({
          query: { organizationId },
          headers: caller.headers,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
  });

  it("binds each key to the environment it was created for", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    for (const environment of ["sandbox", "live"] as const) {
      const created = await auth.api.createApiKey({
        body: { organizationId, name: environment, configId: environment },
        headers: owner.headers,
      });
      expect(created.key.startsWith(`refref_${environment}_`)).toBe(true);
      const verified = await auth.api.verifyApiKey({
        body: { key: created.key },
      });
      expect(verified).toMatchObject({
        valid: true,
        key: { configId: environment },
      });
      expect(apiKeyEnvironment(verified.key?.configId)).toBe(environment);
    }
  });

  it("refuses a key without an environment and writes nothing", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    for (const configId of [undefined, "default", "test", "production"])
      await expect(
        auth.api.createApiKey({
          body: { organizationId, name: "no-environment", configId },
          headers: owner.headers,
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    // A request without a body is refused too, before any Better Auth check.
    const empty = await auth.handler(
      new Request("http://localhost:3000/api/auth/api-key/create", {
        method: "POST",
        headers: { cookie: owner.headers.get("cookie") ?? "" },
      }),
    );
    expect(empty.status).toBe(400);
    expect(
      await db
        .select()
        .from(schema.apikey)
        .where(eq(schema.apikey.referenceId, organizationId)),
    ).toEqual([]);
  });

  it("keeps a key's environment when the key is updated", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const created = await auth.api.createApiKey({
      body: { organizationId, name: "sandbox", configId: "sandbox" },
      headers: owner.headers,
    });
    // Another environment's configuration does not find the key.
    await expect(
      auth.api.updateApiKey({
        body: { keyId: created.id, configId: "live", name: "renamed" },
        headers: owner.headers,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await auth.api.updateApiKey({
      body: { keyId: created.id, configId: "sandbox", name: "renamed" },
      headers: owner.headers,
    });
    const [stored] = await db
      .select()
      .from(schema.apikey)
      .where(eq(schema.apikey.id, created.id));
    expect(stored).toMatchObject({ name: "renamed", configId: "sandbox" });
  });
});

describe("Prefixed Better Auth IDs", () => {
  const prefixes = {
    user: "usr",
    session: "ses",
    account: "acc",
    verification: "vrf",
    rateLimit: "rlm",
    organization: "ws",
    member: "wm",
    invitation: "ivt",
    apikey: "aki",
  };

  it("maps every Better Auth model to an @refref/id prefix", async () => {
    const context = await auth.$context;

    // A new plugin model fails here until it gets a prefix.
    expect(Object.keys(context.tables).sort()).toEqual(
      Object.keys(prefixes).sort(),
    );
    for (const [model, prefix] of Object.entries(prefixes)) {
      expect(context.generateId({ model }), model).toMatch(prefixedId(prefix));
    }
    expect(() => context.generateId({ model: "unknown" })).toThrow(
      "No @refref/id entity type for Better Auth model unknown",
    );
  });

  it("stores prefixed user, session, and account IDs at sign-up", async () => {
    const owner = await signUp();

    expect(owner.userId).toMatch(prefixedId("usr"));
    const sessions = await db
      .select({ id: schema.session.id })
      .from(schema.session)
      .where(eq(schema.session.userId, owner.userId));
    expect(sessions).toEqual([
      { id: expect.stringMatching(prefixedId("ses")) as unknown },
    ]);
    const accounts = await db
      .select({ id: schema.account.id })
      .from(schema.account)
      .where(eq(schema.account.userId, owner.userId));
    expect(accounts).toEqual([
      { id: expect.stringMatching(prefixedId("acc")) as unknown },
    ]);
  });

  it("stores prefixed Workspace and member IDs", async () => {
    const owner = await signUp();
    const member = await signUp();
    const defaultWorkspaceId = await ownedWorkspaceId(owner.userId);
    const created = await auth.api.createOrganization({
      body: { name: "Second", slug: `second-${sequence}` },
      headers: owner.headers,
    });
    await auth.api.addMember({
      body: {
        userId: member.userId,
        organizationId: defaultWorkspaceId,
        role: "member",
      },
    });

    expect(defaultWorkspaceId).toMatch(prefixedId("ws"));
    expect(created.id).toMatch(prefixedId("ws"));
    // Each user owns a default Workspace. The owner also owns `created`,
    // and the member was added to the owner's default Workspace.
    const members = await db
      .select({ id: schema.workspaceMember.id })
      .from(schema.workspaceMember)
      .where(
        inArray(schema.workspaceMember.userId, [owner.userId, member.userId]),
      );
    expect(members).toHaveLength(4);
    for (const row of members) expect(row.id).toMatch(prefixedId("wm"));
  });

  it("stores a prefixed invitation ID that only a verified user can accept", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const invitee = await signUp();
    const invitation = await auth.api.createInvitation({
      body: { email: invitee.email, role: "member", organizationId },
      headers: owner.headers,
    });
    expect(invitation.id).toMatch(prefixedId("ivt"));

    // A session of a user whose email is not verified.
    await db
      .update(schema.user)
      .set({ emailVerified: false })
      .where(eq(schema.user.id, invitee.userId));
    await expect(
      auth.api.acceptInvitation({
        body: { invitationId: invitation.id },
        headers: invitee.headers,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await db
      .update(schema.user)
      .set({ emailVerified: true })
      .where(eq(schema.user.id, invitee.userId));
    const accepted = await auth.api.acceptInvitation({
      body: { invitationId: invitation.id },
      headers: invitee.headers,
    });
    expect(accepted.member).toMatchObject({
      id: expect.stringMatching(prefixedId("wm")) as unknown,
      organizationId,
      userId: invitee.userId,
    });
  });

  it("stores prefixed verification and API key IDs", async () => {
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const context = await auth.$context;

    const verification = await context.internalAdapter.createVerificationValue({
      identifier: `test-${sequence}`,
      value: "value",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(verification?.id).toMatch(prefixedId("vrf"));
    const apiKey = await auth.api.createApiKey({
      body: { organizationId, name: "ids", configId: "live" },
      headers: owner.headers,
    });
    expect(apiKey.id).toMatch(prefixedId("aki"));
  });
});

describe("Email verification", () => {
  it.each([
    ["/request-password-reset", "renderPasswordResetEmail"],
    ["/send-verification-email", "renderEmailVerificationEmail"],
  ] as const)("ответ до завершения: %s conceals a held renderer and failed delivery", async (path, template) => {
    const email = nextEmail();
    await post(auth, "/sign-up/email", { email, password, name: "Private" });
    await auth.drainMail();
    if (path === "/request-password-reset") await verifyEmail(email);
    const diagnostic = vi.fn();
    const instance = createAuth({
      logger: { info: diagnostic, error: diagnostic },
      sendEmail: async (_, mail) => { throw new Error(`do-not-log ${mail.to} ${mail.link}`); },
    });
    const gate = new EventEmitter();
    const held = once(gate, "release");
    const original = templates[template];
    const renderer = vi.spyOn(templates, template).mockImplementation(async (link) => {
      await held;
      return original(link);
    });
    try {
      const request = async (address: string) => {
        const response = await post(instance, path, { email: address });
        return { status: response.status, body: await response.text() };
      };
      const existing = await request(email);
      const absent = await request(nextEmail());
      expect(existing.status).toBe(200);
      expect(existing).toEqual(absent);
      expect(renderer).toHaveBeenCalledTimes(1);
      expect(diagnostic).not.toHaveBeenCalledWith("Email delivery failed");
    } finally {
      gate.emit("release");
      await instance.drainMail();
      renderer.mockRestore();
    }
    expect(diagnostic.mock.calls.filter(([message]) => message === "Email delivery failed")).toHaveLength(1);
    const output = JSON.stringify(diagnostic.mock.calls);
    expect(output).not.toContain(email);
    expect(output).not.toMatch(/token=|do-not-log|accept-invitation\//);
  });
  it("signs a password user in only after the link of the verification mail", async () => {
    const email = nextEmail();
    const signup = await post(auth, "/sign-up/email", {
      email,
      password,
      name: "Verifies",
      callbackURL: `${webappURL}/next`,
    });
    expect(signup.status).toBe(200);
    expect(signup.headers.getSetCookie()).toEqual([]);
    await auth.drainMail();
    const link = new URL(newestEmail(email).link);
    expect(link.origin + link.pathname).toBe(`${authAppURL}/verify-email`);
    expect(link.searchParams.get("callbackURL")).toBe(`${webappURL}/next`);

    const refused = await signIn(email);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED" });

    const cookie = await verifyEmail(email);
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    expect(session?.user).toMatchObject({ email, emailVerified: true });
    expect((await signIn(email)).status).toBe(200);
  });

  it("verifies only from the private receiver, never the log", async () => {
    const instance = createAuth();
    const email = nextEmail();
    await post(instance, "/sign-up/email", { email, password, name: "Private" });
    await instance.drainMail();
    const { subject, link } = newestEmail(email);
    expect(subject).toBe("Confirm your email address for RefRef");
    expect(JSON.stringify(logs)).not.toContain(email);
    expect(JSON.stringify(logs)).not.toContain(link);
    const url = new URL(link);
    expect(url.origin + url.pathname).toBe(`${authAppURL}/verify-email`);
    expect((await openVerificationLink(instance, link)).ok).toBe(true);
    const replay = await openVerificationLink(instance, link);
    expect(replay.headers.getSetCookie().some(c => /session_token=[^;]+/.test(c))).toBe(false);
    const stored = await db.query.user.findFirst({ where: eq(schema.user.email, email) });
    expect(stored).toMatchObject({ emailVerified: true });
  });
});

it("accountWithoutWorkspace: profile and session changes cannot provision a Workspace or retain an old credential", async () => {
  const instance = createAuth({ appURL: webappURL });
  const email = nextEmail();
  const callbackURL = `${webappURL}/participant-portal/join/profile`;
  const signup = await post(instance, "/sign-up/email", { name: "Private", password, email, callbackURL });
  expect(signup.status).toBe(200);
  const cookie = await verifyEmail(email, instance);
  const session = (value: string) => instance.api.getSession({ headers: new Headers({ cookie: value }) });
  const profile = (await session(cookie))!.user;
  expect(profile.email).toBe(email);
  const update = (body: object) => post(instance, "/update-user", body, webappURL, { cookie });
  const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  for (const bad of ["https://outside.test/portrait", "data:image/svg+xml;base64,PHN2Zy8+", "data:image/png;base64,AAAA",
    image.replace("png", "jpeg"), `data:image/png;base64,${"A".repeat(250 * 1024)}`]) {
    expect((await update({ name: "Rejected", image: bad })).status).toBe(400);
    expect((await session(cookie))?.user).toMatchObject({ name: profile.name, image: null });
  }
  expect((await update({ name: "New name", image })).status).toBe(200);
  const login = async (secret: string) => post(instance, "/sign-in/email", { email, password: secret });
  const sessionCookie = (response: Response) => response.headers.getSetCookie().map(s => s.split(";")[0]).join("; ");
  const other = sessionCookie(await login(password));
  expect((await session(other))?.user).toMatchObject({ id: profile.id, name: "New name", image });
  const newPassword = `${password}-changed`;
  const change = (currentPassword: string, server = instance) => post(server, "/change-password",
    { currentPassword, newPassword, revokeOtherSessions: true }, webappURL, { cookie });
  const disabled = createAuth({ appURL: webappURL, enablePasswordAuth: false, enableMagicLinkAuth: true });
  expect((await change(password, disabled)).status).toBe(403);
  expect((await change("wrong-password")).status).toBe(400);
  expect((await session(other))?.user.id).toBe(profile.id);
  expect((await update({ image: null })).status).toBe(200);
  const changed = await change(password);
  expect(changed.status).toBe(200);
  const current = sessionCookie(changed);
  expect((await session(current))?.user).toMatchObject({ id: profile.id, name: "New name", image: null });
  expect(await session(cookie)).toBeNull();
  expect(await session(other)).toBeNull();
  expect((await login(password)).status).toBe(401);
  const again = sessionCookie(await login(newPassword));
  expect((await session(again))?.user).toMatchObject({ id: profile.id, name: "New name", image: null });
  expect((await post(instance, "/sign-out", {}, webappURL, { cookie: again })).status).toBe(200);
  expect(await session(again)).toBeNull();
  expect((await session(current))?.user.id).toBe(profile.id);
  expect(await memberships(profile.id)).toEqual([]);
});

it("methodMatrix: Google uses the local signed provider exchange, closed registration cannot be bypassed by an invite", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = { CORE_URL: coreURL, APP_URL: webappURL, AUTH_APP_URL: authAppURL, ENABLED_SOCIAL_AUTH: "google",
    GOOGLE_CLIENT_ID: "local-client", GOOGLE_CLIENT_SECRET: "local-secret" };
  const schemaEnv = authEnvSchema(false);
  for (const field of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"])
    expect(schemaEnv.safeParse({ ...env, [field]: "" }).success).toBe(false);
  const configured = (closed: boolean) => getAuth(authConfigFromEnv(
    schemaEnv.parse({ ...env, DISABLE_SIGN_UP: String(closed) }), { db, schema, sendEmail: testEmailSender, logger },
  ));
  const open = configured(false);
  const closed = configured(true);
  const portal = `${webappURL}/participant-portal/join/social`;
  const start = (server: Auth, callbackURL: string) => post(server, "/sign-in/social",
    { provider: "google", callbackURL, disableRedirect: true }, authAppURL);
  const wire = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://www.googleapis.com/oauth2/v3/certs")
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "local" }] });
    if (request.url !== "https://oauth2.googleapis.com/token" || request.method !== "POST")
      throw new Error("Unexpected OAuth destination");
    const body = new URLSearchParams(await request.text());
    const sub = body.get("code");
    if (!sub || body.get("redirect_uri") !== `${coreURL}/api/auth/callback/google` || !body.get("code_verifier"))
      throw new Error("Invalid exchange");
    const now = Math.floor(Date.now() / 1000);
    const data = [{ alg: "RS256", kid: "local" }, { sub, email: `${sub}@example.test`, email_verified: true,
      name: "Local Google", picture: "https://outside.test/photo", iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID, iat: now, exp: now + 600 }]
      .map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
    const signature = sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
    return Response.json({ access_token: "synthetic", token_type: "Bearer", expires_in: 600, id_token: `${data}.${signature}` });
  });
  const headers = (response: Response) => new Headers({ cookie: response.headers.getSetCookie().map(s => s.split(";")[0]).join("; ") });
  async function exchange(server: Auth, code: string, callbackURL: string) {
    const startResponse = await start(server, callbackURL);
    expect(startResponse.status).toBe(200);
    const authorization = new URL((await startResponse.json() as { url: string }).url);
    expect(authorization.origin).toBe("https://accounts.google.com");
    expect(authorization.searchParams.get("client_id")).toBe(env.GOOGLE_CLIENT_ID);
    const callback = new URL(authorization.searchParams.get("redirect_uri")!);
    expect(callback.href).toBe(`${coreURL}/api/auth/callback/google`);
    callback.searchParams.set("state", authorization.searchParams.get("state")!);
    callback.searchParams.set("code", code);
    const result = await server.handler(new Request(callback, { headers: headers(startResponse) }));
    expect(result.status).toBe(302);
    const session = await server.api.getSession({ headers: headers(result) });
    return { user: session?.user, destination: new URL(result.headers.get("location")!) };
  }
  try {
    expect((await start(auth, portal)).ok).toBe(false);
    expect(wire).not.toHaveBeenCalled();
    const first = await exchange(open, "google-portal", portal);
    expect(first.destination.href).toBe(portal);
    expect(first.user).toMatchObject({ email: "google-portal@example.test", emailVerified: true, image: null });
    expect(await memberships(first.user!.id)).toEqual([]);
    expect((await exchange(closed, "google-portal", portal)).user?.id).toBe(first.user!.id);
    const merchant = await exchange(open, "google-merchant", `${authAppURL}/callback`);
    expect(await memberships(merchant.user!.id)).toMatchObject([{ role: "owner" }]);
    const owner = await signUp();
    const organizationId = await ownedWorkspaceId(owner.userId);
    const email = "google-closed@example.test";
    const { id } = await auth.api.createInvitation({ headers: owner.headers, body: { organizationId, email, role: "member" } });
    const callbackURL = `${authAppURL}/accept-invitation/${id}`;
    const denied = await exchange(closed, "google-closed", callbackURL);
    expect(denied.user).toBeUndefined();
    expect(denied.destination.origin + denied.destination.pathname).toBe(`${authAppURL}/callback`);
    expect(denied.destination.searchParams.has("error")).toBe(true);
    expect((await post(closed, "/sign-up/email", { name: "Invited", email, password, callbackURL }, authAppURL)).status).toBe(400);
    expect(await db.$count(schema.user, eq(schema.user.email, email))).toBe(0);
    expect(await db.query.invitation.findFirst({ where: eq(schema.invitation.id, id) })).toMatchObject({ status: "pending" });
  } finally { wire.mockRestore(); }
});

it("profileName: personal and Workspace edits store 1–100 characters after trimming", async () => {
  const owner = await signUp();
  const organizationId = await ownedWorkspaceId(owner.userId);
  const headers = { cookie: owner.headers.get("cookie")! };
  const name = "A".repeat(100);
  for (const update of [
    (name: string) => post(auth, "/update-user", { name }, webappURL, headers),
    (name: string) => post(auth, "/organization/update", { organizationId, data: { name } }, webappURL, headers),
  ]) {
    expect((await update(`  ${name}  `)).status).toBe(200);
    for (const invalid of ["   ", `${name}B`]) expect((await update(invalid)).status).toBe(400);
  }
  expect((await auth.api.getSession({ headers: owner.headers }))?.user.name).toBe(name);
  expect((await db.query.workspace.findFirst({ where: eq(schema.workspace.id, organizationId) }))?.name).toBe(name);
});

it("inviteLifecycle: expired history cannot hide a current invitation on resend", async () => {
  const owner = await signUp(), admin = await signUp(), recipient = await signUp();
  const organizationId = await ownedWorkspaceId(owner.userId);
  await auth.api.addMember({ body: { userId: admin.userId, organizationId, role: "admin" } });
  const { email, headers } = recipient;
  const { invitation } = schema;
  const rows = await db.insert(invitation).values(Array.from({ length: 101 }, () => ({
    organizationId, inviterId: admin.userId, email, role: "member", status: "pending", expiresAt: new Date(0),
  }))).returning({ id: invitation.id });
  const first = await db.select({ id: invitation.id }).from(invitation).where(and(
    eq(invitation.email, email), eq(invitation.organizationId, organizationId), eq(invitation.status, "pending"),
  )).limit(100);
  const { id } = rows.find(row => !first.some(item => item.id === row.id))!;
  await db.update(invitation).set({ expiresAt: new Date(Date.now() + 60_000) }).where(eq(invitation.id, id));
  expect((await auth.leaveWorkspace(admin.userId, organizationId)).status).toBe("left");
  const resent = await auth.api.createInvitation({
    headers: owner.headers, body: { email, role: "member", organizationId, resend: true },
  });
  await auth.drainMail();
  expect(resent.id).toBe(id);
  expect(new URL(newestEmail(email).link).pathname).toBe(`/accept-invitation/${id}`);
  expect(await db.$count(invitation, eq(invitation.email, email))).toBe(101);
  expect(await auth.api.getInvitation({ headers, query: { id } })).toMatchObject({
    email, inviterEmail: owner.email, role: "member", status: "pending",
  });
  await auth.api.acceptInvitation({ headers, body: { invitationId: id } });
  expect(await memberships(recipient.userId)).toContainEqual({ workspaceId: organizationId, role: "member" });
});
