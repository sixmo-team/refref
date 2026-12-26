import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { journey, ownerOf, profiles } from "./autonomy.mjs";
import { packedSDKs } from "./packed-sdks.mjs";

// A fresh jar per account. A native API key never travels to Console, and
// neither a cookie nor private credentials can follow a redirect.
function client(stand) {
  const ca = readFileSync(stand.caFile);
  const jar = new Map();
  return async (surface, path, body, { key, method = body === undefined ? "GET" : "POST", status = [200, 201] } = {}) => {
    const origin = stand.origins[surface];
    const target = new URL(path, origin);
    assert.ok(target.origin === origin && target.protocol === "https:" && !target.username && !target.password);
    const headers = {};
    if (surface === "core") {
      headers.origin = path.startsWith("/api/auth/") && !path.includes("/refref/") ? stand.origins.auth : stand.origins.app;
      if (jar.size) headers.cookie = [...jar.values()].join("; ");
    }
    if (key) {
      assert.equal(surface, "api");
      headers["x-api-key"] = key;
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await new Promise((resolve, reject) => {
      const req = request(target, { ca, method, headers, agent: false, signal: AbortSignal.timeout(15000) }, resolve);
      req.once("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    let text = "";
    res.setEncoding("utf8");
    for await (const chunk of res) {
      text += chunk;
      assert.ok(text.length <= 4_000_000);
    }
    assert.ok(status.includes(res.statusCode));
    if (surface === "core") for (const set of res.headers["set-cookie"] ?? []) {
      const pair = set.split(";", 1)[0];
      const name = pair.slice(0, pair.indexOf("="));
      if (pair.endsWith("=") && pair.length === name.length + 1) jar.delete(name);
      else jar.set(name, pair);
    }
    return text && /application\/json/.test(res.headers["content-type"] ?? "") ? JSON.parse(text) : text;
  };
}

async function account(stand) {
  const send = client(stand);
  const core = (path, body, options) => send("core", path, body, options);
  const auth = (path, data) => core("/api/auth/" + path, data);
  const email = `${randomUUID()}@example.test`;
  await auth("sign-up/email", { email, password: randomUUID(), name: "Offline seller", callbackURL: `${stand.origins.auth}/callback` });
  const mail = await stand.readMail(email);
  const link = new URL(/href="([^"]+)"/.exec(mail.html)[1].replaceAll("&amp;", "&"));
  const token = link.searchParams.get("token");
  assert.ok(link.origin === stand.origins.auth && link.pathname === "/verify-email" && token);
  await auth("verify-email?token=" + encodeURIComponent(token));
  const session = await auth("get-session");
  assert.ok(session?.user.email === email && session.user.emailVerified);
  const list = await auth("organization/list");
  assert.equal(list.length, 1);
  const workspaceId = list[0].id;
  const workspace = `/apps/v1/workspaces/${workspaceId}`;
  const project = await core(workspace + "/projects", { name: "Offline", url: stand.origins.app });
  assert.ok(project.id && project.sandbox?.id && project.id !== project.sandbox.id);
  const base = `${workspace}/projects/${project.id}`;
  const created = await auth("refref/api-keys", { organizationId: workspaceId, configId: "live", preset: "full_access",
    name: "Private test", projectIds: [project.id] });
  assert.ok(created.key);
  const api = (path, data, status) => send("api", `/v1/${path}`, data, { key: created.key, status });
  const console = (path, body, options) => core(base + path, body, options);
  return { core, console, base, project, api, auth, workspaceId, send, apiKey: created.key };
}

async function sale(stand, webhook) {
  const { project, console, api } = await account(stand);
  const projectId = project.id;
  const program = await console("/programs", { name: "Local loyalty", landingPageUrl: `${stand.origins.app}/`, kind: "loyalty",
    rules: [{ name: "Welcome", eventType: "signup", beneficiaryRole: "subject", purpose: "primary",
      terms: { benefitKind: "credit", calculation: "fixed", currency: "USD", currencyExponent: 2,
        fixedAmountMinor: "500", durationMode: "once", changeNote: "Welcome" } }] });
  const programId = program.id;
  await console(`/programs/${programId}/delivery-settings`, { creditMethod: webhook ? "operator" : "manual" }, { method: "PUT" });
  const endpoint = webhook && await console("/webhooks", { url: stand.webhookOrigin + "/events", eventTypes: ["reward.earned"], fulfillmentMode: "explicit" });
  assert.equal((await console(`/programs/${programId}/publish`, {})).status, "active");
  const participant = { kind: "individual", externalId: randomUUID() };
  await api("enrollments", { participant, programId, projectId });
  const first = { projectId, type: "signup", sourceEventId: randomUUID(), participant, actor: participant };
  const fact = await api("track/events", first);
  assert.ok(fact.success && fact.eventId);
  const order = { projectId, participant, actor: participant, type: "purchase", purchase: { resourceType: "invoice",
    externalResourceId: randomUUID(), paidAt: new Date().toISOString(), currency: "USD", currencyExponent: 2,
    paidAmountMinor: "600", taxMinor: "100", commissionableAmountMinor: "500" } };
  const payment = await api("track/events", order);
  assert.ok(payment.success && payment.eventId !== fact.eventId);
  const dormant = await stand.autonomy("inspect", {});
  assert.ok(!dormant.worker.enabled && dormant.worker.passes === 0);
  await stand.autonomy("restart", { worker: true, allowWebhook: webhook, ...(webhook && { receiverSecret: endpoint.secret }) });
  const advance = () => stand.autonomy("advance", { milliseconds: 60_000 });
  await advance();
  await advance();
  const earned = await console("/rewards");
  assert.equal(earned.length, 1);
  const [reward] = earned;
  assert.ok(String(reward.amountMinor) === "500" && reward.currency === "USD" && reward.programId === programId);
  assert.equal(reward.fulfillmentStatus, "pending");
  if (webhook) {
    const delivered = await console("/webhook-deliveries");
    assert.equal(delivered.length, 1);
    const delivery = delivered[0];
    assert.ok(delivery.endpointId === endpoint.id && delivery.subjectId === reward.id && delivery.lastStatusCode === 202);
    const received = await stand.readWebhook(delivery.eventId);
    assert.equal(received.id, delivery.eventId);
  }
  const confirmation = { externalReference: randomUUID() };
  const fulfill = () => console(`/rewards/${reward.id}/fulfillment`, confirmation);
  assert.equal((await fulfill()).fulfillmentStatus, "fulfilled");
  assert.equal((await api("track/events", first)).eventId, fact.eventId);
  assert.equal((await api("track/events", order)).eventId, payment.eventId);
  await advance();
  assert.deepEqual((await console("/rewards")).map(r => [r.id, r.fulfillmentStatus]), [[reward.id, "fulfilled"]]);
  if (webhook) {
    await console(`/webhooks/${endpoint.id}/remove`, {});
    await console(`/webhooks/${endpoint.id}/test`, { eventType: "reward.earned" }, { status: [404] });
  }
}

for (const profile of profiles) {
  const check = (name, work) => test(`${profile}: ${name}`, { timeout: 1_000_000 }, () => journey(profile, name, work));
  if (profile !== "fresh") test(`${profile}: sdkReplay`, { timeout: 1_000_000 }, t =>
    journey(profile, "sdkReplay", async (stand, { history }) => {
      const { legacyCjs, legacyEsm, nativeCjs, nativeEsm } = await packedSDKs(t);
      const { workspaceId, projectId } = history;
      const send = client(stand);
      await send("core", "/api/auth/sign-in/email", ownerOf(stand, workspaceId));
      const classic = await send("core", "/api/auth/refref/api-keys", {
        organizationId: workspaceId, name: "Offline classic", configId: "live", preset: "partner",
        actions: ["classic"], projectId,
      });
      assert.ok(classic.key);
      const merchant = await account(stand);
      const timestamp = new Date().toISOString();
      const oldOrder = { productId: projectId, timestamp,
        payload: { userId: randomUUID(), orderId: randomUUID(), orderAmount: 0.05, currency: "USD" } };
      const participant = { kind: "individual", externalId: randomUUID() };
      const invoice = { projectId: merchant.project.id, participant, actor: participant,
        purchase: { resourceType: "invoice", externalResourceId: randomUUID(), paidAt: timestamp, currency: "USD",
          currencyExponent: 2, paidAmountMinor: "7", taxMinor: "2", commissionableAmountMinor: "5" } };
      // Restrict fetch trust in this isolated test process to the VM's own CA.
      const original = getCACertificates("default");
      setDefaultCACertificates([readFileSync(stand.caFile, "utf8")]);
      try {
        const direct = new legacyCjs.RefRefAPIClient(classic.key, stand.origins["classic-api"]);
        const partner = new legacyEsm.RefRefAPIClient(classic.key, `${stand.origins.partner}/tracking`);
        const native = sdk => new sdk.RefRefAPIClient(merchant.apiKey, stand.origins.api);
        const first = await direct.trackPurchase(oldOrder);
        const second = await native(nativeEsm).trackPurchase(invoice);
        assert.ok(first.success && first.data.eventId && second.success && second.eventId && first.data.eventId !== second.eventId);
        await stand.autonomy("restart", { worker: false, allowWebhook: false });
        const replay = await partner.trackPurchase(oldOrder);
        assert.ok(replay.success && replay.data.eventId === first.data.eventId);
        const nativeReplay = await native(nativeCjs).trackPurchase(invoice);
        assert.ok(nativeReplay.success && nativeReplay.eventId === second.eventId);
      } finally { setDefaultCACertificates(original); }
    }));
  check("noBlindProbe", async (stand, before) => {
    const send = client(stand);
    for (const [service, path] of [["api", "/health"], ["classic-api", "/health"], ["partner", "/tracking/health"], ["core", "/health"]])
      assert.equal((await send(service, path)).ok, true);
    assert.match(await send("classic-api", "/openapi"), /\/track\/signup/);
    assert.match(await send("partner", "/tracking/openapi"), /\/offer\/reserve/);
    if (before.history) {
      for (const [name, path] of [["partner", "/r/"], ["classic-refer", "/"]])
        await send(name, path + before.history.code, undefined, { status: [302, 307] });
    }
    assert.deepEqual((await stand.autonomy("inspect", {})).db, before.db);
  });
  check("localLimits", async stand => {
    const { workspaceId, project, core, console, send } = await account(stand);
    // These are request bounds, not a limit on the merchant's program size.
    const rules = Array.from({ length: 21 }, (_, i) => ({ name: `Bonus ${i + 1}`, eventType: "signup",
      beneficiaryRole: "subject", purpose: "bonus", terms: { benefitKind: "cash", calculation: "fixed",
        fixedAmountMinor: "100", currency: "USD", currencyExponent: 2, changeNote: "Merchant bonus" } }));
    const campaign = { name: "Bounded", kind: "loyalty", landingPageUrl: `${stand.origins.app}/` };
    await console("/programs", { ...campaign, rules }, { status: [400] });
    const { id } = await console("/programs", { ...campaign, rules: rules.slice(0, 20) });
    const list = () => console(`/programs/${id}/benefit-rules`);
    assert.equal((await list()).length, 20);
    await console("/benefit-rules", { ...rules[20], programId: id });
    assert.equal((await list()).length, 21);
    const projects = [project.id];
    for (let i = 1; i <= 200; i++) {
      await pause(125); // Exercise the real gateway without exhausting its 10 req/s bucket.
      const created = await core(`/apps/v1/workspaces/${workspaceId}/projects`, { name: `Owner ${i}` });
      projects.push(created.id);
    }
    assert.equal(new Set(projects).size, 201);
    const issue = (name, projectIds, status) => core("/api/auth/refref/api-keys", {
      name, projectIds, organizationId: workspaceId, configId: "live", preset: "full_access",
    }, { status });
    await issue("Oversized", projects, [400]);
    const first = await issue("Full slice", projects.slice(0, 200), [200]);
    const second = await issue("Last slice", projects.slice(200), [200]);
    for (const [key, own, foreign] of [[first.key, projects[199], projects[200]], [second.key, projects[200], projects[0]]]) {
      assert.ok(key);
      await send("api", `/v1/participants?projectId=${own}`, undefined, { key });
      await send("api", `/v1/participants?projectId=${foreign}`, undefined, { key, status: [403, 404] });
    }
  });
  check("merchantReplay", async stand => {
    const a = await account(stand), b = await account(stand);
    await b.core(a.base, undefined, { status: [404] });
    const data = { type: "signup", projectId: a.project.id, sourceEventId: randomUUID(), participant: { kind: "individual", externalId: randomUUID() } };
    const receipt = await a.api("track/events", data);
    assert.ok(receipt.success && receipt.eventId);
    assert.equal((await a.api("track/events", data)).eventId, receipt.eventId);
    for (const projectId of [a.project.sandbox.id, b.project.id]) await a.api("track/events", { ...data, projectId }, [403, 404]);
    await a.auth("sign-out", {});
    await a.core(a.base, undefined, { status: [401] });
  });
  check("badCertificate", async stand => {
    await stand.autonomy("smtp", { certificate: "wrong-host" });
    await client(stand)("core", "/api/auth/sign-up/email", { name: "TLS rejection", email: `${randomUUID()}@example.test`, password: randomUUID() });
    const refused = await stand.autonomy("inspect", {});
    assert.ok(refused.smtp.rejected > 0 && !refused.smtp.captured && !refused.smtp.plaintext);
    await stand.autonomy("smtp", { certificate: "valid" });
    await account(stand);
  });
  check("workerReplay", stand => sale(stand, false));
  check("isolatedRecipients", stand => sale(stand, true));
}
