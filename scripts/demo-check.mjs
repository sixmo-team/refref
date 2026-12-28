#!/usr/bin/env node
// Run against the explicitly selected local demo only.
//
//   1. A referrer signs up in the demo store and reads its share link from
//      Widget init.
//   2. A browser opens the share link on the redirect service, and the
//      landing script exchanges the handoff for a handle (`POST /v1/capture`).
//   3. A referee signs up in the demo store with that handle; the store
//      identifies the handle with the signup Event.
//   4. The referee buys a plan: a qualifying `purchase` Event.
//   5. The `/v1` API shows the referral and the earned Reward of the referrer.
//
import { demoDestination, demoOrigins } from "./demo-origins.mjs";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const urls = demoOrigins(process.env);
const projectId = "prj_refref_demo";
const apiKey = process.env.REFREF_DEMO_API_KEY || process.env.REFREF_API_KEY;
const timeoutMs = Number(process.env.DEMO_CHECK_TIMEOUT_MS || "60000");
if (!apiKey || apiKey.length < 32 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
    timeoutMs > 300_000 || (process.env.REFREF_PROJECT_ID && process.env.REFREF_PROJECT_ID !== projectId))
  throw new Error("Missing demo key or invalid demo options");

const step = (text) => console.log(`\n== ${text}`);
const ok = (text) => console.log(`   ok  ${text}`);
function check(condition, text) {
  if (!condition) throw new Error(text);
}

/** A request with a JSON answer. A status outside `expect` is an error. */
async function call(url, { expect = [200], ...init } = {}) {
  const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  if (!expect.includes(response.status)) {
    await response.body?.cancel();
    throw new Error(`Unexpected HTTP status ${response.status}`);
  }
  try {
    return { response, body: await response.json() };
  } catch (error) {
    // Redirects and the landing page need not have JSON bodies.
    if (!(error instanceof SyntaxError)) throw error;
    return { response };
  }
}
const json = (body, headers = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});
/** A read of the `/v1` API with the Workspace API key of the demo. */
const v1 = async (path) =>
  (await call(`${urls.api}/v1${path}`, { headers: { "X-Api-Key": apiKey } }))
    .body;

/** Repeats `read` until it returns a value, at most `timeoutMs`. */
async function eventually(what, read) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(1000);
  }
}

/** Signs up a user in the demo store; returns its ID and session cookie. */
async function storeSignup(name, cookie) {
  const email = `${name.toLowerCase()}-${randomUUID().slice(0, 8)}@example.com`;
  const { response, body } = await call(`${urls.store}/api/signup`, {
    ...json(
      { name, email, password: randomUUID(), referralConsent: Boolean(cookie) },
      cookie ? { Cookie: cookie } : {},
    ),
    expect: [201],
  });
  const session = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .find((value) => value.startsWith("session="));
  check(session, "The demo store set no session cookie.");
  return { id: body.user.id, email, session };
}

async function main() {
  step("Services");
  for (const [name, url] of Object.entries({
    API: `${urls.api}/health`,
    "redirect service": `${urls.refer}/health`,
    core: `${urls.core}/health`,
    "demo store": `${urls.store}/signup`,
  })) {
    await eventually(name, async () => {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      await response.body?.cancel();
      return response.ok;
    });
    ok(`${name} answers`);
  }
  // The demo setup is complete when the API key reads the demo Project.
  await eventually("the demo setup (API key and Project)", () =>
    v1(`/programs?projectId=${projectId}`),
  );
  ok(`the demo API key reads the Project ${projectId}`);

  step("Referrer: sign-up in the demo store");
  const referrer = await storeSignup("Riley");
  ok("referrer enrolled");
  const { body: token } = await call(`${urls.store}/api/refref/token`, {
    headers: { Cookie: referrer.session },
  });
  const { body: init } = await call(`${urls.api}/v1/widget/init`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token.token}` },
  });
  const link = init.referralLinks?.[0]?.url;
  check(link, "Widget init gave no share link.");
  ok("Widget init returned a share link");

  step("Click: the share link on the redirect service");
  const click = demoDestination(link, urls.refer);
  const { response: redirect } = await call(click, { expect: [307] });
  const landing = demoDestination(redirect.headers.get("location"), urls.store, "/signup");
  const handoffToken = landing.searchParams.get("refref_handoff");
  check(handoffToken, "The redirect carries no handoff.");
  await call(landing);
  ok("the issued 307 opens the local signup page");
  // The landing script of the page does this exchange in a browser.
  const { body: capture } = await call(
    `${urls.api}/v1/capture`,
    json({ handoffToken }),
  );
  check(capture.handle, "Capture gave no handle.");
  ok("POST /v1/capture exchanges the handoff for a handle");

  step("Referee: sign-up in the demo store with the handle");
  const referee = await storeSignup(
    "Sam",
    `refref_handle=${encodeURIComponent(capture.handle)}`,
  );
  ok("referee signed up with the handle");

  step("Referee: a purchase (Pro plan, USD 29.99)");
  const { body: purchase } = await call(
    `${urls.store}/api/purchase`,
    json(
      { planId: "pro", requestId: randomUUID() },
      { Cookie: referee.session },
    ),
  );
  ok("purchase Event recorded");

  step("Result: the referral and the Reward, from the /v1 API");
  // RefRef names each participant by the external ID that the store sent.
  const { data: participants } = await v1(
    `/participants?projectId=${projectId}`,
  );
  const participantId = (externalId) =>
    participants.find((row) => row.externalId === externalId)?.id;
  const ids = {
    referrer: participantId(referrer.id),
    referee: participantId(referee.id),
  };
  check(ids.referrer && ids.referee, "A participant is missing.");
  // The referral worker of core decides the Events after intake.
  const referral = await eventually("the referral of the referee", async () => {
    const { data } = await v1(`/referrals?projectId=${projectId}`);
    return data.find((row) => row.refereeParticipantId === ids.referee);
  });
  check(
    referral.referrerParticipantId === ids.referrer,
    "The referral names another referrer.",
  );
  ok("referral belongs to the expected referrer");
  const reward = await eventually("the Reward of the purchase", async () => {
    const { rewards } = await v1(`/rewards?projectId=${projectId}`);
    return rewards.find((row) => row.eventId === purchase.eventId);
  });
  check(
    reward.beneficiaryRole === "referrer" &&
      reward.beneficiary.externalId === referrer.id,
    "The Reward credits another participant.",
  );
  // The demo Program pays its referrer 20% of each sale: 20% of 2999 is 600.
  check(
    reward.money?.amountMinor === "600" && reward.money.currency === "USD",
    "The Reward is not USD 6.00.",
  );
  ok("USD 6.00 (20% of 29.99) rewarded to the referrer");
  console.log("\nDemo check passed.");
}

main().catch((error) => {
  const status = /^Unexpected HTTP status [1-5][0-9]{2}$/.test(error?.message) ? error.message : "step failed";
  console.error(`Demo check failed: ${status}`);
  process.exitCode = 1;
});
