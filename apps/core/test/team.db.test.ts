import { consoleContracts } from "@refref/api-contracts/apps/v1";
import { partnerSchema, schema, type DBType } from "@refref/coredb";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { beforeAll, expect, it, vi } from "vitest";
import { sentEmails, testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { migratedDatabase } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";

const env = parseEnv({
  NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
  DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false",
  CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: "http://app.test",
  ENABLE_MAGIC_LINK_AUTH: "true",
});
const password = "synthetic-team-password";
const origin = env.AUTH_APP_URL;
let db: DBType;
let app: FastifyInstance;

beforeAll(async () => {
  const cluster = await startPostgres();
  try {
    db = drizzle(await migratedDatabase(cluster, "team"), { schema });
    app = await buildApp({ db, env, sendEmail: testEmailSender });
  } catch (error) {
    await cluster.close();
    throw error;
  }
  return async () => {
    try { await app.close(); } finally { await cluster.close(); }
  };
});

const get = (path: string, cookie = "") => app.inject({
  method: "GET", url: `/api/auth/${path}`, headers: { origin, cookie },
});
const post = (path: string, payload: Record<string, unknown>, cookie = "") => app.inject({
  method: "POST", url: `/api/auth/${path}`, headers: { origin, cookie }, payload,
});
const cookies = (response: LightMyRequestResponse) =>
  response.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");

// Read a new delivery, not a previous verification or reset for the same address.
async function delivery(email: string, path: string, host = origin) {
  await vi.waitFor(() => expect(sentEmails.some(mail => mail.to === email)).toBe(true), { timeout: 5000 });
  const [message] = sentEmails.splice(sentEmails.findIndex(mail => mail.to === email), 1);
  if (!message) throw new Error("Missing mail");
  const url = new URL(message.link);
  expect(url.origin === host && url.pathname === path).toBe(true);
  return url;
}

async function session(response: LightMyRequestResponse, email: string) {
  const cookie = cookies(response);
  const current = await get("get-session", cookie);
  expect(current.statusCode).toBe(200);
  const { user } = current.json<{ user: { id: string; email: string; emailVerified: boolean } }>();
  expect(user.email).toBe(email);
  expect(user.emailVerified).toBe(true);
  return { cookie, email, id: user.id };
}

async function verify(email: string, callbackURL: string) {
  const url = await delivery(email, "/verify-email");
  expect(url.searchParams.get("callbackURL") === callbackURL).toBe(true);
  const token = url.searchParams.get("token");
  if (!token) throw new Error("Missing verification token");
  const verified = await get(`verify-email?token=${encodeURIComponent(token)}`);
  expect(verified.statusCode).toBe(200);
  return session(verified, email);
}

async function account(name: string, callbackURL = `${origin}/callback`) {
  const email = `${name}@example.test`;
  const signup = await post("sign-up/email", { name, email, password, callbackURL });
  expect(signup.statusCode).toBe(200);
  expect(signup.cookies.length).toBe(0);
  return verify(email, callbackURL);
}

async function workspace(name: string) {
  const owner = await account(name);
  const list = await get("organization/list", owner.cookie);
  expect(list.statusCode).toBe(200);
  const [workspace] = list.json<{ id: string; slug: string }[]>();
  if (!workspace) throw new Error("Missing owner Workspace");
  return { owner, organizationId: workspace.id, slug: workspace.slug };
}

async function invite(cookie: string, organizationId: string, email: string, role = "member", resend = false) {
  const created = await post("organization/invite-member", { organizationId, email, role, resend }, cookie);
  expect(created.statusCode).toBe(200);
  const { id } = created.json<{ id: string }>();
  if (!id) throw new Error("Missing invitation ID");
  const link = await delivery(email, `/accept-invitation/${id}`);
  expect(link.search).toBe("");
  expect([...new URLSearchParams(link.hash.slice(1))]).toEqual([["email", email]]);
  return id;
}
type InvitationPage = {
  items: { id: string; email: string; invitedBy: string; expiresAt: string }[];
  nextCursor?: string;
};
const accept = (cookie: string, invitationId: string) => post("organization/accept-invitation", { invitationId }, cookie);
const roles = (workspaceId: string, userId: string) => db.select({ role: schema.workspaceMember.role })
  .from(schema.workspaceMember).where(and(eq(schema.workspaceMember.workspaceId, workspaceId), eq(schema.workspaceMember.userId, userId)));
const status = async (id: string) => (await db.query.invitation.findFirst({ where: eq(schema.invitation.id, id) }))?.status;

it("inviteLifecycle: owner and admin can list invitations; member cannot retrieve IDs through list or full organization", async () => {
  const { owner, organizationId, slug } = await workspace("list-owner");
  const admin = await account("list-admin");
  const member = await account("list-member");
  for (const [user, role] of [[admin, "admin"], [member, "member"]] as const) {
    const id = await invite(owner.cookie, organizationId, user.email, role);
    expect((await accept(user.cookie, id)).statusCode).toBe(200);
  }
  const email = "pending-list@example.test";
  const invitationId = await invite(admin.cookie, organizationId, email);
  const byId = `?organizationId=${organizationId}`;
  for (const user of [owner, admin]) {
    const response = await get(`organization/list-invitations${byId}`, user.cookie);
    expect(response.statusCode).toBe(200);
    const listed = response.json<{ id: string; status: string; email: string }[]>();
    expect(listed.some(row => row.id === invitationId && row.email === email && row.status === "pending")).toBe(true);
  }
  // Being an owner in the active Workspace must not grant access in another.
  const own = await db.query.workspaceMember.findFirst({
    where: and(eq(schema.workspaceMember.userId, member.id), eq(schema.workspaceMember.role, "owner")),
  });
  if (!own || own.workspaceId === organizationId) throw new Error("Missing independent owner Workspace");
  const activate = async (id: string) => {
    expect((await post("organization/set-active", { organizationId: id }, member.cookie)).statusCode).toBe(200);
  };
  await activate(own.workspaceId);
  for (const query of [byId, `?organizationSlug=${encodeURIComponent(slug)}`, ""]) {
    if (!query) await activate(organizationId);
    if (query === byId || !query) {
      const denied = await get(`organization/list-invitations${query}`, member.cookie);
      expect(denied.statusCode).toBe(403);
      expect(denied.body.includes(invitationId)).toBe(false);
    }
    const full = await get(`organization/get-full-organization${query}`, member.cookie);
    expect(full.statusCode).toBe(200);
    const result = full.json<{ id: string; invitations?: unknown[] }>();
    expect(result.id).toBe(organizationId);
    expect(result.invitations == null || (Array.isArray(result.invitations) && !result.invitations.length)).toBe(true);
    expect(full.body.includes(invitationId) || full.body.includes(email)).toBe(false);
  }
  expect((await post("organization/cancel-invitation", { invitationId }, member.cookie)).statusCode).toBe(403);
  expect((await post("organization/invite-member", { organizationId, email, role: "member", resend: true }, member.cookie)).statusCode).toBe(403);
  expect(await status(invitationId)).toBe("pending");
});

it("inviteLifecycle: admin pages skip owner grants and direct cancellation requires ownership of the invitation's Workspace", async () => {
  const { owner, organizationId } = await workspace("owner-invites");
  const admin = await account("other-workspace-owner");
  await db.insert(schema.workspaceMember).values({ workspaceId: organizationId, userId: admin.id, role: "admin" });
  const roles = ["owner", "admin", "member, owner", "member", " owner ,admin"];
  const rows = roles.map((role, i) => ({
    id: `ivt_ordered${i}`, email: `invite${i}@owner.test`, role,
    organizationId, inviterId: owner.id, status: "pending", expiresAt: new Date(Date.now() + 60_000),
  }));
  await db.insert(schema.invitation).values(rows);
  const page = async (cookie: string, query: string) => {
    const response = await get(`refref/invitations?organizationId=${organizationId}&${query}`, cookie);
    expect(response.statusCode).toBe(200);
    return response.json<InvitationPage>();
  };
  const first = await page(admin.cookie, "status=pending&limit=1");
  expect(first).toMatchObject({ items: [{ id: "ivt_ordered1" }], nextCursor: "ivt_ordered1" });
  const last = await page(admin.cookie, `status=pending&limit=1&after=${first.nextCursor}`);
  expect(last.items.map(row => row.id)).toEqual(["ivt_ordered3"]);
  expect(last.nextCursor).toBeUndefined();
  expect((await page(admin.cookie, "limit=100")).items.map(row => row.email))
    .toEqual(["invite1@owner.test", "invite3@owner.test"]);
  expect((await page(owner.cookie, "limit=100")).items.map(row => row.id)).toEqual(rows.map(row => row.id));

  const cancel = (cookie: string, invitationId: string) => post("organization/cancel-invitation", { invitationId }, cookie);
  for (const id of ["ivt_ordered0", "ivt_ordered2", "ivt_ordered4"]) {
    expect((await cancel(admin.cookie, id)).statusCode).toBe(403);
    expect(await status(id)).toBe("pending");
    expect((await cancel(owner.cookie, id)).statusCode).toBe(200);
    expect(await status(id)).toBe("canceled");
  }
  expect((await cancel(admin.cookie, "ivt_ordered3")).statusCode).toBe(200);
  expect(await status("ivt_ordered3")).toBe("canceled");
  await db.update(schema.invitation).set({ expiresAt: new Date(0) }).where(eq(schema.invitation.id, "ivt_ordered1"));
  expect((await cancel(owner.cookie, "ivt_ordered1")).statusCode).toBe(400);
  expect(await status("ivt_ordered1")).toBe("pending");
});

it("inviteLifecycle: resend keeps one pending invitation; cancellation prevents acceptance", async () => {
  const { owner, organizationId } = await workspace("cancel-owner");
  const recipient = await account("cancel-recipient");
  const id = await invite(owner.cookie, organizationId, recipient.email);
  expect(await invite(owner.cookie, organizationId, recipient.email, "member", true) === id).toBe(true);
  expect(await db.$count(schema.invitation, and(eq(schema.invitation.organizationId, organizationId),
    eq(schema.invitation.email, recipient.email), eq(schema.invitation.status, "pending")))).toBe(1);
  expect((await post("organization/cancel-invitation", { invitationId: id }, owner.cookie)).statusCode).toBe(200);
  expect(await status(id)).toBe("canceled");
  expect([400, 403, 404]).toContain((await accept(recipient.cookie, id)).statusCode);
  expect(await status(id)).toBe("canceled");
  expect(await roles(organizationId, recipient.id)).toEqual([]);
});

it("inviteLifecycle: only the verified recipient can read and explicitly accept once", async () => {
  const { owner, organizationId } = await workspace("read-owner");
  const other = await account("wrong-recipient");
  const recipient = await account("right-recipient");
  const id = await invite(owner.cookie, organizationId, recipient.email);
  const read = (cookie: string) => get(`organization/get-invitation?id=${encodeURIComponent(id)}`, cookie);
  expect((await read("")).statusCode).toBe(401);
  expect((await accept("", id)).statusCode).toBe(401);
  expect([400, 403, 404]).toContain((await read(other.cookie)).statusCode);
  expect([400, 403, 404]).toContain((await accept(other.cookie, id)).statusCode);
  expect(await roles(organizationId, other.id)).toEqual([]);
  expect(await status(id)).toBe("pending");

  // A real session can outlive a change in mailbox eligibility.
  await db.update(schema.user).set({ emailVerified: false }).where(eq(schema.user.id, recipient.id));
  expect((await read(recipient.cookie)).statusCode).toBe(403);
  expect((await accept(recipient.cookie, id)).statusCode).toBe(403);
  expect(await roles(organizationId, recipient.id)).toEqual([]);
  expect(await status(id)).toBe("pending");
  const callbackURL = `${origin}/accept-invitation/${id}`;
  const login = await post("sign-in/email", { email: recipient.email, password, callbackURL });
  expect(login.statusCode).toBe(403);
  expect(login.json<{ code: string }>().code).toBe("EMAIL_NOT_VERIFIED");
  expect(login.cookies.length).toBe(0);
  const verified = await verify(recipient.email, callbackURL);
  expect(verified.id).toBe(recipient.id);
  const invitation = await read(verified.cookie);
  expect(invitation.statusCode).toBe(200);
  expect(invitation.json<{ id: string }>().id === id).toBe(true);
  expect(await status(id)).toBe("pending");
  expect(await roles(organizationId, recipient.id)).toEqual([]);
  expect((await accept(verified.cookie, id)).statusCode).toBe(200);
  expect(await status(id)).toBe("accepted");
  expect([400, 403, 404]).toContain((await accept(verified.cookie, id)).statusCode);
  expect(await roles(organizationId, recipient.id)).toEqual([{ role: "member" }]);
});

it.each(["invitation", "program"])("inviteLifecycle cleanReset: magic and password recovery return to the same %s without granting a role", async target => {
  const { owner, organizationId } = await workspace(`return-${target}-owner`);
  const name = `return-${target}`;
  const email = `${name}@example.test`;
  const id = await invite(owner.cookie, organizationId, email);
  const callbackURL = target === "invitation" ? `${origin}/accept-invitation/${id}` : `${env.APP_URL}/participant-portal/join/prog_1`;
  const recipient = await account(name, callbackURL);
  expect(await roles(organizationId, recipient.id)).toEqual([]);
  expect((await post("sign-in/magic-link", { email, callbackURL })).statusCode).toBe(200);
  const magic = await delivery(email, "/api/auth/magic-link/verify", env.CORE_URL);
  expect(magic.searchParams.get("callbackURL") === callbackURL).toBe(true);
  const open = () => get(`magic-link/verify${magic.search}`);
  const response = await open();
  expect(response.statusCode).toBe(302);
  expect(response.headers.location === callbackURL).toBe(true);
  const signedIn = await session(response, email);
  expect(signedIn.id).toBe(recipient.id);
  const replay = await open();
  expect(replay.statusCode).toBe(302);
  expect(replay.cookies.some(cookie => cookie.name.endsWith("session_token") && cookie.value)).toBe(false);
  expect(await roles(organizationId, recipient.id)).toEqual([]);

  const redirectTo = `${origin}/reset-password?redirectTo=${encodeURIComponent(callbackURL)}`;
  expect((await post("request-password-reset", { email, redirectTo })).statusCode).toBe(200);
  const reset = await delivery(email, "/reset-password");
  const next = reset.searchParams.get("redirectTo");
  expect(next === (target === "invitation" ? `/accept-invitation/${id}` : callbackURL)).toBe(true);
  const token = reset.searchParams.get("token");
  if (!next || !token) throw new Error("Missing password recovery data");
  const newPassword = `${password}-changed`;
  const change = () => post("reset-password", { token, newPassword });
  const changed = await change();
  expect(changed.statusCode).toBe(200);
  expect(changed.cookies.some(cookie => cookie.name.endsWith("session_token") && cookie.value)).toBe(false);
  expect((await change()).statusCode).toBe(400);
  const revoked = await get("get-session", signedIn.cookie);
  expect(revoked.statusCode).toBe(200);
  expect(revoked.json() === null).toBe(true);
  const login = await post("sign-in/email", { email, password: newPassword, callbackURL: new URL(next, origin).href });
  expect(login.statusCode).toBe(200);
  expect(login.json<{ url: string }>().url === callbackURL).toBe(true);
  expect((await session(login, email)).id).toBe(recipient.id);
  expect(await roles(organizationId, recipient.id)).toEqual([]);
  expect(await status(id)).toBe("pending");
});

it("cleanReset: only the target's old password and sessions stop working", async () => {
  const target = await account("credential-target");
  const other = await account("credential-peer");
  expect((await post("request-password-reset", { email: target.email })).statusCode).toBe(200);
  const reset = await delivery(target.email, "/reset-password");
  const token = reset.searchParams.get("token");
  const newPassword = `${password}-new`;
  const change = () => post("reset-password", { token, newPassword });
  expect((await change()).statusCode).toBe(200);
  expect((await change()).statusCode).toBe(400);
  expect((await get("get-session", target.cookie)).json()).toBeNull();
  expect((await get("get-session", other.cookie)).json<{ user: { id: string } }>().user.id).toBe(other.id);
  expect((await post("sign-in/email", { email: target.email, password })).statusCode).toBe(401);
  expect((await session(await post("sign-in/email", { email: target.email, password: newPassword }), target.email)).id).toBe(target.id);
  expect((await session(await post("sign-in/email", { email: other.email, password }), other.email)).id).toBe(other.id);
});

it("inviteLifecycle: expired mail is history, not an available invitation or a membership", async () => {
  const { owner, organizationId } = await workspace("expiry-owner");
  const recipient = await account("expiry-recipient");
  const id = await invite(owner.cookie, organizationId, recipient.email);
  await db.update(schema.invitation).set({ expiresAt: new Date(0) }).where(eq(schema.invitation.id, id));
  const page = `refref/invitations?organizationId=${organizationId}`;
  expect((await get(page, owner.cookie)).json<InvitationPage>().items).toMatchObject([
    { id, invitedBy: "expiry-owner", expiresAt: new Date(0).toISOString() },
  ]);
  expect((await get(`${page}&status=pending`, owner.cookie)).json<InvitationPage>().items).toEqual([]);
  expect((await accept(recipient.cookie, id)).statusCode).toBe(400);
  expect(await roles(organizationId, recipient.id)).toEqual([]);
  expect(await status(id)).toBe("pending");
});

it("teamScope: the existing session gains and loses access as soon as its role changes", async () => {
  const { owner, organizationId } = await workspace("role-owner");
  const member = await account("role-recipient");
  const grant = await invite(owner.cookie, organizationId, member.email);
  expect((await accept(member.cookie, grant)).statusCode).toBe(200);
  const pending = await invite(owner.cookie, organizationId, "pending-role@example.test");
  const url = `/apps/v1/workspaces/${organizationId}/team`;
  const headers = { origin: env.APP_URL, cookie: member.cookie, "x-refref-user": member.id };
  const team = () => app.inject({ url: `${url}?userId=${member.id}`, headers });
  const list = (cookie: string) => get(`refref/invitations?organizationId=${organizationId}&status=pending`, cookie);
  expect((await list(owner.cookie)).json<InvitationPage>().items).toMatchObject([{ id: pending }]);
  const denied = await list(member.cookie);
  expect(denied.statusCode).toBe(403);
  expect(denied.body.includes(pending)).toBe(false);
  const current = consoleContracts["workspace.team"].response.parse((await team()).json());
  expect(current).toMatchObject({ currentUserRole: "member", members: [{ userId: member.id }] });
  const edit = (operation: string, role?: string) => app.inject({
    method: "POST", url: `${url}/${operation}`,
    headers: { origin: env.APP_URL, cookie: owner.cookie, "x-refref-user": owner.id },
    payload: { memberId: current.members[0]!.memberId, role },
  });
  expect((await edit("role", "admin")).statusCode).toBe(200);
  expect((await list(member.cookie)).json<InvitationPage>().items).toMatchObject([{ id: pending }]);
  expect(consoleContracts["workspace.team"].response.parse((await team()).json()).currentUserRole).toBe("admin");
  expect((await edit("remove")).statusCode).toBe(200);
  expect((await team()).statusCode).toBe(404);
  expect((await list(member.cookie)).statusCode).toBe(403);
  expect(await roles(organizationId, member.id)).toEqual([]);
});

it("teamScope: save or clear the selected Workspace profile without replacing its slug or deleting its resources", async () => {
  const { owner, organizationId: personal } = await workspace("workspace-owner");
  const member = await account("workspace-member");
  const logo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const slug = "checked-workspace";
  const create = () => post("organization/create", { name: "Managed", slug }, owner.cookie);
  const created = await create();
  expect(created.statusCode).toBe(200);
  const organizationId = created.json<{ id: string }>().id;
  expect(await roles(organizationId, owner.id)).toEqual([{ role: "owner" }]);
  expect((await create()).statusCode).toBe(400);
  expect(await db.$count(schema.workspace, eq(schema.workspace.slug, slug))).toBe(1);
  const id = await invite(owner.cookie, organizationId, member.email);
  expect((await accept(member.cookie, id)).statusCode).toBe(200);
  const headers = { origin: env.APP_URL, cookie: owner.cookie, "x-refref-user": owner.id };
  const project = await app.inject({ method: "POST", headers, url: `/apps/v1/workspaces/${organizationId}/projects`,
    payload: { name: "Persistent", url: "https://example.test" } });
  expect(project.statusCode).toBe(200);
  const key = await post("refref/api-keys", { organizationId, configId: "live", name: "Managed", preset: "integration" }, owner.cookie);
  expect(key.statusCode).toBe(200);
  expect((await post("organization/set-active", { organizationId: personal }, owner.cookie)).statusCode).toBe(200);
  const update = (data: object, cookie = owner.cookie) => post("organization/update", { organizationId, data }, cookie);
  const profile = (id: string) => db.query.workspace.findFirst({ where: eq(schema.workspace.id, id) });
  const before = await profile(personal);
  expect((await update({ name: "Renamed", logo })).statusCode).toBe(200);
  expect(await profile(organizationId)).toMatchObject({ name: "Renamed", slug, logo });
  expect((await update({ name: "Other" }, member.cookie)).statusCode).toBe(403);
  expect((await update({ logo: "https://external.test/image" })).statusCode).toBe(400);
  expect((await update({ slug: "new-slug", name: "No" })).statusCode).toBe(400);
  expect((await post("organization/delete", { organizationId }, owner.cookie)).statusCode).toBe(404);
  expect(await profile(organizationId)).toMatchObject({ name: "Renamed", slug, logo });
  expect((await update({ logo: null })).statusCode).toBe(200);
  expect(await profile(organizationId)).toMatchObject({ name: "Renamed", logo: null, slug });
  expect(await profile(personal)).toEqual(before);
  const { session } = (await get("get-session", owner.cookie)).json<{ session: { activeOrganizationId: string | null } }>();
  expect(session.activeOrganizationId).toBe(personal);
  expect(await roles(organizationId, owner.id)).toEqual([{ role: "owner" }]);
  expect(await roles(organizationId, member.id)).toEqual([{ role: "member" }]);
  const { id: projectId } = consoleContracts["project.create"].response.parse(project.json());
  expect(await db.query.project.findFirst({ where: eq(schema.project.id, projectId) })).toMatchObject({ workspaceId: organizationId });
  expect(await db.$count(schema.apikey, and(eq(schema.apikey.referenceId, organizationId), eq(schema.apikey.id, key.json<{ id: string }>().id)))).toBe(1);
});

it.each(["banned", "service"])("livePerson: stale %s credentials cannot inspect or consume a pending invitation", async state => {
  const { owner, organizationId } = await workspace(`stale-owner-${state}`);
  const member = await account(`stale-${state}`);
  const id = await invite(owner.cookie, organizationId, member.email);
  const read = () => get(`organization/get-invitation?id=${id}`, member.cookie);
  expect((await read()).statusCode).toBe(200);
  await db.insert(partnerSchema.accountState).values({ userId: member.id,
    banned: state === "banned", service: state === "service", banExpires: new Date(0) });
  expect((await read()).statusCode).toBe(403);
  expect((await accept(member.cookie, id)).statusCode).toBe(403);
  expect(await status(id)).toBe("pending");
  expect(await roles(organizationId, member.id)).toEqual([]);
});
