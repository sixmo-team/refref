import { partnerSchema as p, schema } from "@refref/coredb";
import { type ConsoleOperation, consoleContracts, templateTermsInput } from "@refref/api-contracts/apps/v1";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEmailSender } from "../../../packages/auth/test/mail-stub.js";
import { startPostgres } from "../../../packages/coredb/test/disposable-postgres.js";
import { createTenantWorld, migratedDatabase, type TenantWorld } from "../../../packages/coredb/test/tenant-world.js";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { consoleRequest } from "./console-route-table.js";
import { signUpVerified } from "./verified-sign-up.js";

const origin = "http://app.test";
let cluster: Awaited<ReturnType<typeof startPostgres>>, world: TenantWorld, app: FastifyInstance;
let owner: Awaited<ReturnType<typeof login>>, member: typeof owner;
async function login(role: "admin" | "member") {
  const session = await signUpVerified(app, { headers: { origin },
    payload: { email: `${role}@seller.test`, password: "synthetic-test-password", name: role } });
  const userId = session.json<{ user: { id: string } }>().user.id;
  await app.db.insert(schema.workspaceMember).values({ workspaceId: world.workspaceA, userId, role });
  return { userId, cookie: session.cookies.map(({ name, value }) => `${name}=${value}`).join("; ") };
}
beforeAll(async () => {
  cluster = await startPostgres();
  const sql = await migratedDatabase(cluster, "program_api");
  world = await createTenantWorld(sql);
  app = await buildApp({ db: drizzle(sql, { schema }), sendEmail: testEmailSender,
    env: parseEnv({ NODE_ENV: "test", REFREF_MAIL_TRANSPORT: "capture", LOG_LEVEL: "silent",
      CORE_URL: "http://core.test", AUTH_APP_URL: "http://auth.test", APP_URL: origin,
      DATABASE_URL: "postgres://localhost/unused", REFERRAL_WORKER_ENABLED: "false" }) });
  owner = await login("admin");
  member = await login("member");
  await app.db.insert(p.projectPolicy).values({ projectId: world.p2.sandboxProjectId, ingress: "partner", customerKind: "individual" });
}, 60_000);
afterAll(async () => { try { await app?.close(); } finally { await cluster?.close(); } });
function send(user: typeof owner, op: ConsoleOperation, data: Record<string, unknown>, projectId = world.p2.sandboxProjectId) {
  return app.inject({ ...consoleRequest(op, { workspaceId: world.workspaceA, projectId }, data),
    headers: { origin, cookie: user.cookie, "x-refref-user": user.userId } });
}

it("memberShell: one slot, presentation only, no hidden coupon or status escalation", async () => {
  const create = (patch = {}) => send(member, "partner.create", { name: "Readers", templateId: "single-sided", ...patch });
  for (const wrong of [{ templateId: "affiliate" }, { status: "active" }, { name: " " }, { name: "x".repeat(101) }])
    expect((await create(wrong)).statusCode).toBe(400);
  const results = await Promise.all([create(), create()]);
  expect(results.map(x => x.statusCode).sort()).toEqual([200, 409]);
  const shell = consoleContracts["partner.create"].response.parse(results.find(r => r.statusCode === 200)!.json());
  expect(shell.status).toBe("pending_setup");
  const { programId, revision } = shell;
  const edit = (patch: object) => send(member, "partner.update", { programId, revision, ...patch });
  for (const patch of [{ name: "a", actions: [] }, { selfService: true }, { serverTracking: true }, { status: "active" },
    { widgetConfig: { referralLink: "https://foreign.test/r/injected" } },
    { widgetConfig: { cssVariables: { "--primary": "url(https://foreign.test)" } } },
    { brandConfig: { primaryColor: "#ffffff", landingPageUrl: "javascript:alert(1)" } }]) expect((await edit(patch)).statusCode).toBe(400);
  expect((await edit({ brandConfig: { primaryColor: "#aa22cc", landingPageUrl: "https://unrelated.example.test/" } })).statusCode).not.toBe(200);
  const saved = await edit({ brandConfig: { primaryColor: "#aa22cc", landingPageUrl: world.p2.landingPageUrl } });
  expect(saved.statusCode).toBe(200);
  expect((await edit({ name: "stale" })).statusCode).toBe(409);
  const data = { programId, revision: saved.json().revision, cash: { valueType: "fixed", currency: "EUR", value: 0.01 } };
  expect((await send(member, "partner.configure", data)).statusCode).toBe(403);
  expect((await send(owner, "partner.configure", { ...data, cash: { ...data.cash, value: 0.001 } })).statusCode).toBe(400);
  const single = await send(owner, "partner.configure", data);
  expect(single.json().status).toBe("active");
  const view = await send(member, "partner.get", { programId });
  expect(view.json().rules).toMatchObject([{ type: "referrer_purchase_reward", isActive: true }]);
  expect(view.json()).not.toHaveProperty("approvedBy");
  expect((await send(member, "partner.settings", { programId })).statusCode).toBe(403);
  expect((await send(owner, "partner.get", { programId }, world.p1.sandboxProjectId)).statusCode).toBe(404);
  expect((await send(member, "partner.archive", { programId, revision: single.json().revision })).statusCode).toBe(403);
  expect(view.json().widgetConfig).toMatchObject({ title: "Earn with every referral", icon: "zap",
    subtitle: "Earn €0.01 for every successful referral", cssVariables: { "--widget-primary": "#aa22cc" }, referralLink: "" });
  // An imported extension and a non-renderable CSS declaration are not editable
  // by this client. Neither disappears when the merchant edits a single color.
  const legacy = { ...view.json().widgetConfig, extension: "private", referralLink: "https://old.test/r/secret",
    cssVariables: { "--radius": "1rem", "--unknown": "url(https://old.test)" } };
  const [imported] = await app.db.update(p.program).set({
    config: sql`jsonb_set(${p.program.config}, '{widgetConfig}', ${JSON.stringify(legacy)}::jsonb)`,
    revision: sql`${p.program.revision} + 1`,
  }).where(eq(p.program.id, programId)).returning({ revision: p.program.revision });
  const patch = await send(member, "partner.update", { programId, revision: imported!.revision,
    widgetConfig: { title: "Приглашение", cssVariables: { "--primary": "#884422" } } });
  expect(patch.statusCode).toBe(200);
  expect((await send(owner, "partner.configure", { programId, revision: patch.json().revision,
    cash: { valueType: "percentage", currency: "EUR", value: 0.000001 } })).statusCode).toBe(200);
  const design = (await send(member, "partner.get", { programId })).json().widgetConfig;
  expect(design).toEqual({ ...view.json().widgetConfig, title: "Приглашение",
    cssVariables: { ...legacy.cssVariables, "--primary": "#884422" } });
  const [stored] = await app.db.select({ config: p.program.config }).from(p.program).where(eq(p.program.id, programId));
  expect(stored?.config).toMatchObject({ widgetConfig: { ...design, referralLink: "", extension: "private" } });
  expect(JSON.stringify(stored?.config)).not.toContain(legacy.referralLink);
});

it("only an untouched shell releases its template slot", async () => {
  const newShell = () => send(member, "partner.create", { name: "Unused", templateId: "double-sided" });
  const shell = (await newShell()).json();
  const deleted = await send(owner, "partner.archive", { programId: shell.programId, revision: shell.revision });
  expect(deleted.json().status).toBe("deleted");
  expect((await send(member, "partner.get", { programId: shell.programId })).statusCode).toBe(404);
  const next = await newShell();
  expect(next.statusCode).toBe(200);
  expect(next.json().programId).not.toBe(shell.programId);
});

it.each([
  ["professional", false, true, false, false, false],
  ["consumer", true, false, true, true, false],
  ["tech", false, true, false, false, true],
  ["other", true, true, false, true, false],
  ["malformed", true, true, false, true, false],
  [undefined, true, true, false, true, false],
] as const)("initial design uses the selected project's audience (%s) and only a safe logo", async (
  targetAudience, facebook, linkedin, instagram, whatsapp, telegram,
) => {
  const name = `Shop ${targetAudience ?? "default"}`;
  const pair = await send(owner, "project.create", { name });
  const { id: projectId } = consoleContracts["project.create"].response.parse(pair.json());
  const logo = targetAudience === "malformed" ? "http://insecure.test/logo.png" : "https://shop.test/logo.png";
  const metadata = targetAudience === "malformed" ? "not JSON" : JSON.stringify({ targetAudience });
  await app.db.update(schema.project).set({ metadata, logo }).where(eq(schema.project.id, projectId));
  await app.db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const create = await send(member, "partner.create", { name: "Readers", templateId: "single-sided" }, projectId);
  const { programId, revision } = consoleContracts["partner.create"].response.parse(create.json());
  expect((await send(owner, "partner.configure", { programId, revision,
    cash: { valueType: "fixed", value: 5, currency: "USD" } }, projectId)).statusCode).toBe(200);
  const { widgetConfig } = (await send(member, "partner.get", { programId }, projectId)).json();
  expect(widgetConfig).toMatchObject({ productName: name, logoUrl: targetAudience === "malformed" ? "" : logo,
    enabledPlatforms: { facebook, linkedin, instagram, whatsapp, telegram, twitter: true, email: true } });
});

it.each(["single-sided", "double-sided"])("reviews the selected %s only, preserving edits, history and the other slot", async templateId => {
  const { projectId, landingPageUrl } = world.p2;
  const logo = "https://p2.example.test/logo.png";
  await app.db.update(schema.project).set({ logo, metadata: JSON.stringify({ targetAudience: "professional" }) })
    .where(eq(schema.project.id, projectId));
  await app.db.insert(p.projectPolicy).values([world.p1.projectId, projectId].map(id => ({
    projectId: id, ingress: "partner" as const, customerKind: "individual" as const,
  }))).onConflictDoNothing();
  const input = { name: "Reader rewards", templateId };
  const create = (project: string) => send(owner, "partner.create", input, project);
  const legacy = consoleContracts["partner.create"].response.parse((await create(world.p1.projectId)).json());
  const { programId, revision } = consoleContracts["partner.create"].response.parse((await create(projectId)).json());
  expect(programId).not.toBe(legacy.programId);
  expect((await create(projectId)).statusCode).toBe(409);
  expect((await create(world.p3.projectId)).statusCode).toBe(404);
  const route = consoleRequest("partner.create", { workspaceId: world.workspaceA, projectId }, input);
  expect((await app.inject({ ...route, url: route.url.replace(`/projects/${projectId}`, ""),
    headers: { origin, cookie: owner.cookie, "x-refref-user": owner.userId } })).statusCode).toBe(404);
  const read = async (user = member) => consoleContracts["partner.get"].response.parse(
    (await send(user, "partner.get", { programId }, projectId)).json());
  expect(await read()).toMatchObject({ programId, templateId, status: "pending_setup", rules: [], widgetConfig: null });
  expect(await read(owner)).toEqual(await read());
  expect((await send(owner, "partner.get", { programId }, world.p1.projectId)).statusCode).toBe(404);

  const brandConfig = { primaryColor: "#123456", landingPageUrl };
  const presentation = (revision: number, patch: object) => send(member, "partner.update", { programId, revision, ...patch }, projectId);
  const branded = await presentation(revision, { brandConfig });
  const discount = { valueType: "percentage", value: 10, currency: "RUB" };
  const terms = (revision: number, value: number) => ({ programId, revision, serverTracking: true, firstPaidOnly: true,
    cash: { valueType: "percentage", currency: "RUB", value }, currency: "RUB", basis: "payable_amount",
    ...(templateId === "double-sided" && { discount }) });
  const setup = terms(branded.json().revision, 25);
  expect((await send(member, "partner.configure", setup, projectId)).statusCode).toBe(403);
  expect((await send(owner, "partner.configure", setup, projectId)).json().status).toBe("pending_approval");
  const draft = await read();
  expect(draft.widgetConfig).toMatchObject({ productName: "Project P2", logoUrl: logo,
    title: templateId === "double-sided" ? "Share & Earn Together" : "Earn with every referral",
    shareMessage: expect.stringContaining("Project P2"), cssVariables: { "--widget-primary": "#123456" },
    enabledPlatforms: { linkedin: true, facebook: false } });
  expect(draft.rewardConfig?.referee).toEqual(templateId === "double-sided" ? { ...discount, type: "discount" } : undefined);
  expect(draft.rules).toMatchObject([{ isActive: true, config: { conditions: { firstPaidOnly: true },
    reward: { type: "cash", unit: "percent", amount: 25, currency: "RUB" } } }]);
  const confirmation = (view: typeof draft) => ({ programId, revision: view.revision, version: view.version,
    termsFingerprint: view.termsFingerprint, reviewFingerprint: view.reviewFingerprint, reviewedPeriod: view.period,
    currency: "RUB", basis: "payable_amount", calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true });
  const approve = (view: typeof draft) => send(owner, "partner.approve", confirmation(view), projectId);
  expect((await send(member, "partner.approve", confirmation(draft), projectId)).statusCode).toBe(403);
  expect((await send(owner, "partner.approve", { ...confirmation(draft), basis: undefined }, projectId)).statusCode).toBe(400);
  const reviews = () => app.db.select().from(p.programReview).where(eq(p.programReview.programId, programId)).orderBy(p.programReview.version);
  expect(await reviews()).toEqual([]);
  expect((await approve(draft)).statusCode).toBe(200);
  const approved = await read();
  expect(approved).toMatchObject({ status: "active", serverTracking: true, rules: draft.rules });
  expect((await send(owner, "partner.configure", terms(approved.revision, 25), projectId)).statusCode).toBe(200);
  expect(await read()).toEqual(approved);
  const before = await reviews();
  expect(before).toMatchObject([{ approvedBy: owner.userId, version: draft.version }]);

  const subtitle = "Our customers";
  const renamed = await presentation(approved.revision, { name: "New name", widgetConfig: { subtitle } });
  const saved = await send(owner, "partner.configure", terms(renamed.json().revision, 30), projectId);
  expect(saved.json().status).toBe("pending_approval");
  expect((await approve(draft)).statusCode).toBe(409);
  const pending = await read();
  expect(pending.rules.filter(rule => rule.isActive)).toMatchObject([{ config: { reward: { amount: 30, unit: "percent", currency: "RUB" } } }]);
  expect(pending.rules).toContainEqual({ ...draft.rules[0], isActive: false });
  expect((await send(owner, "partner.settings", { programId }, projectId)).json().economics).toBeNull();
  expect((await approve(pending)).statusCode).toBe(200);
  const current = await read();
  expect(current).toMatchObject({ status: "active", name: "New name", widgetConfig: { ...draft.widgetConfig, subtitle } });
  expect(await reviews()).toEqual([before[0], expect.objectContaining({ approvedBy: owner.userId, version: current.version,
    rewardConfig: expect.objectContaining({ referrer: expect.objectContaining({ value: 30 }) }) })]);
  const change = { programId, revision: current.revision };
  expect((await send(owner, "partner.update", { ...change, name: "Replace", rewardConfig: approved.rewardConfig }, projectId)).statusCode).toBe(400);
  expect((await send(member, "partner.archive", change, projectId)).statusCode).toBe(403);
  expect(await read()).toEqual(current);

  await app.db.insert(p.eventDefinition).values({ id: "signup", name: "Signup", type: "signup" }).onConflictDoNothing();
  const eventId = `signup-${templateId}`;
  await app.db.insert(p.event).values({ projectId, programId, id: eventId, definitionId: "signup",
    profile: "partner", transport: "web", mode: "classic", outcome: "processed", ruleSnapshot: { revision: 1, rules: [] } });
  expect((await send(owner, "partner.archive", change, projectId)).json().status).toBe("archived");
  expect((await read()).status).toBe("archived");
  expect((await create(projectId)).statusCode).toBe(409);
  expect(await app.db.select().from(p.event).where(eq(p.event.id, eventId))).toMatchObject([{ programId, projectId }]);
  expect((await send(member, "partner.get", { programId: legacy.programId }, world.p1.projectId)).json())
    .toMatchObject({ ...legacy, name: input.name, rules: [] });
});

it.each(["startDate", "endDate"] as const)("a competing %s invalidates the reviewed period and stale member design", async field => {
  const pair = await send(owner, "project.create", { name: `Review ${field}`, url: "https://shop.test" });
  const { id: projectId } = consoleContracts["project.create"].response.parse(pair.json());
  await app.db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  const programId = `review-${field}`;
  const notification = { welcomeEmail: { enabled: true, subject: "Welcome", template: "Hello" }, installation: { completed: true } };
  await app.db.insert(p.program).values({ id: programId, projectId, mode: "classic", name: "Imported",
    templateId: "double-sided", status: "pending_setup", config: { notification,
      actions: [{ actionId: "referral", reward: { amount: -15, currency: "USD", privateExtension: "not for Console" } }] } });
  const read = async () => consoleContracts["partner.get"].response.parse((await send(member, "partner.get", { programId }, projectId)).json());
  const input = { programId, revision: 1, serverTracking: true };
  expect((await send(owner, "partner.configure", { ...input, discount: { valueType: "percentage", value: 50 } }, projectId)).statusCode).toBe(400);
  expect(await read()).toMatchObject({ status: "pending_setup", rewardConfig: null, rules: [],
    history: { installationComplete: true, referralReward: { amount: -15, currency: "USD" } } });
  const wire = (await send(member, "partner.get", { programId }, projectId)).body;
  expect(wire).not.toMatch(/not for Console|welcomeEmail|Hello|privateExtension/);
  const cash = { valueType: "percentage", currency: "RUB", value: 3 };
  expect((await send(owner, "partner.configure", { ...input, cash, basis: "payable_amount" }, projectId)).statusCode).toBe(200);
  const old = await read();
  const period = { ...old.period, [field]: "2099-01-01T12:00:00.000Z" };
  expect((await send(owner, "partner.configure", { ...input, revision: old.revision, ...period }, projectId)).statusCode).toBe(200);
  const approve = (view: typeof old, reviewedPeriod = view.period) => send(owner, "partner.approve", {
    programId, revision: view.revision, version: view.version, currency: view.currency, basis: view.basis,
    termsFingerprint: view.termsFingerprint, reviewFingerprint: view.reviewFingerprint, reviewedPeriod,
    calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true,
  }, projectId);
  const changed = await read();
  expect((await approve(old)).statusCode).toBe(409);
  expect((await approve(changed, old.period)).statusCode).toBe(409);
  expect(await read()).toMatchObject({ period, status: "pending_approval", serverTracking: false });
  const edit = (revision: number, primaryColor: string) => send(member, "partner.update", { programId, revision,
    brandConfig: { primaryColor, landingPageUrl: "https://shop.test/" } }, projectId);
  for (const [status, color] of [["pending_approval", "#113355"], ["active", "#224466"]] as const) {
    if (status === "active") expect((await approve(await read())).statusCode).toBe(200);
    const before = await read();
    expect((await edit(old.revision, "#112233")).statusCode).toBe(409);
    expect(await read()).toEqual(before);
    expect((await edit(before.revision, color)).statusCode).toBe(200);
    const fresh = await read();
    expect(fresh).toMatchObject({ status, period, serverTracking: status === "active", rules: old.rules,
      rewardConfig: { referrer: cash }, termsFingerprint: old.termsFingerprint, brandConfig: { primaryColor: color } });
    expect(fresh.rules).toMatchObject([{ isActive: true, config: { reward: { amount: 3, currency: "RUB" } } }]);
    expect(await app.db.select().from(p.program).where(eq(p.program.id, programId)))
      .toMatchObject([{ config: { notification, actions: [{ actionId: "referral", reward: { amount: -15,
        privateExtension: "not for Console" } }] }, approvedBy: status === "active" ? owner.userId : null }]);
  }
});

it("keeps all nine native templates, a blank draft and its independently editable copies outside partner slots", async () => {
  const call = (op: ConsoleOperation, data: Record<string, unknown> = {}) => send(owner, op, data, world.p1.sandboxProjectId);
  const gallery = consoleContracts["programTemplates.getAll"].response.parse((await call("programTemplates.getAll")).json());
  expect(gallery.map(t => t.id).sort()).toEqual(["cash-per-customer", "cashback", "credits-for-both", "extra-storage",
    "free-month", "friend-discount", "give-get-credit", "signup-and-purchase", "welcome-credit"]);
  const landingPageUrl = "https://native.example.test/invite";
  const { id } = (await call("program.create", { name: "Blank", landingPageUrl })).json<{ id: string }>();
  expect((await call("program.publish", { id })).statusCode).toBe(409);
  expect((await call("program.getById", { id })).json()).toMatchObject({ name: "Blank", status: "draft" });
  const units = new Set<string>();
  for (const { name, kind, rules, widget } of gallery) {
    for (const { terms: { unit } } of rules) {
      if (!unit || units.has(unit.key)) continue;
      expect((await call("customUnits.create", unit)).json()).toMatchObject(unit);
      units.add(unit.key);
    }
    const created = await call("program.create", { name, kind, landingPageUrl, widgetConfig: { title: widget.title },
      rules: rules.map(({ terms, ...rule }) => ({ ...rule, terms: templateTermsInput(terms, "Initial offer") })) });
    expect(created.json()).toMatchObject({ name, kind, status: "draft", config: { widgetConfig: { title: widget.title } } });
    const source = created.json<{ id: string }>();
    expect((await call("program.publish", { id: source.id })).json()).toMatchObject({ status: "active" });
    const copy = (await call("program.duplicate", { id: source.id, name: "Copy" })).json();
    expect(copy).toMatchObject({ kind, status: "draft", config: created.json().config });
    expect(copy.id).not.toBe(source.id);
    const copied = (await call("benefitRules.getByProgram", { programId: copy.id })).json();
    expect(copied).toHaveLength(rules.length);
    for (const { name, beneficiaryRole, eventType } of rules)
      expect(copied).toContainEqual(expect.objectContaining({ name, beneficiaryRole, eventType, programId: copy.id }));
    expect((await call("program.getById", { id: source.id })).json()).toMatchObject({ name, status: "active" });
  }
});

it("requires a workspace, project and session for every view of setup and rules; foreign writes leave the original intact", async () => {
  const projectId = world.p1.sandboxProjectId;
  const programId = "scoped-reader";
  const foreign = { projectId: world.p3.projectId, id: "foreign-reader", mode: "classic" as const, name: "Private",
    templateId: "single-sided", status: "active", config: {} };
  await app.db.insert(p.projectPolicy).values([projectId, foreign.projectId].map(id => ({
    projectId: id, ingress: "partner" as const, customerKind: "individual" as const,
  })));
  await app.db.insert(p.program).values([foreign, { ...foreign, projectId, id: programId, name: "Reader" }]);
  await app.db.insert(p.rule).values({ projectId, programId, id: "local-cash", isActive: true, origin: "custom", name: "Local",
    type: "bonus", config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee",
      reward: { type: "cash", unit: "fixed", currency: "USD", amount: 2 } } });
  const route = consoleRequest("partner.get", { workspaceId: world.workspaceA, projectId }, { programId });
  for (const user of [owner, member]) {
    const headers = { origin, cookie: user.cookie };
    expect((await send(user, "partner.get", { programId }, projectId)).json()).toMatchObject({
      programId, name: "Reader", rules: [{ id: "local-cash" }], brandConfig: null, widgetConfig: null,
    });
    expect((await send(user, "partner.get", { programId: foreign.id }, projectId)).statusCode).toBe(404);
    expect((await send(user, "partner.get", { programId: foreign.id }, foreign.projectId)).statusCode).toBe(404);
    expect((await app.inject({ ...route, headers: { ...headers, "x-refref-user": world.users.ownerB.userId } })).statusCode).toBe(403);
    expect((await app.inject({ ...route, headers, url: route.url.replace(world.workspaceA, world.workspaceB) })).statusCode).toBe(404);
    const invalidQueries: Record<string, string>[] = [{ scope: "null" }, { scope: "{}" }, { workspaceId: world.workspaceA },
      { scope: JSON.stringify({ userId: user.userId, organizationId: world.workspaceA, productId: projectId }) }, { unexpected: "true" }];
    for (const query of invalidQueries)
      expect((await app.inject({ ...route, headers, query })).statusCode).toBe(400);
    for (const url of [`/apps/v1/partner/programs/${programId}`, route.url.replace(`/projects/${projectId}`, "")])
      expect((await app.inject({ url, headers })).statusCode).toBe(404);
  }
  expect((await app.inject(route)).statusCode).toBe(401);
  const change = { programId: foreign.id, revision: 1 };
  for (const [operation, patch] of [
    ["partner.configure", { cash: { valueType: "fixed", currency: "USD", value: 5 } }],
    ["partner.update", { name: "Forged" }],
    ["partner.update", { widgetConfig: { title: "Forged" } }],
    ["partner.archive", {}],
  ] as const) {
    for (const project of [projectId, foreign.projectId])
      expect((await send(owner, operation, { ...change, ...patch }, project)).statusCode).toBe(404);
  }
  expect(await app.db.select().from(p.program).where(eq(p.program.id, foreign.id))).toMatchObject([{ ...foreign, revision: 1 }]);
  expect(await app.db.$count(p.rule, eq(p.rule.programId, foreign.id))).toBe(0);
});
