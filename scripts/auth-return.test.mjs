import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { require: load } = createRequire(new URL("../apps/core/package.json", import.meta.url))("tsx/cjs/api");
const {
  callbackPath, checkedCallback, checkedResetReturn, consoleDestination, resetReturn,
} = load("../packages/types/src/auth-callback.ts", import.meta.url);

const app = "https://app.example.test";
const auth = "https://auth.example.test";
const config = { appURL: app, trustedOrigins: [app, auth, "https://other.example.test"] };
const check = value => checkedCallback(value, config, auth);

test("checkedReturn: a trusted Console query, fragment and Unicode survive a single nested callback and reset", () => {
  const target = `${app}/work/programs?tab=rules&label=Zoë#section`;
  const wrapped = auth + callbackPath(target);
  assert.equal(check(wrapped), wrapped);
  assert.equal(check(callbackPath(target)), wrapped);
  assert.equal(check(target), new URL(target).href);
  assert.equal(check(`${app}/foo/../programs`), `${app}/programs`);
  assert.equal(check("https://other.example.test/orders"), "https://other.example.test/orders");
  assert.equal(consoleDestination(`${auth}/sign-out`, config, auth), undefined);
  const reset = resetReturn(target, config, auth);
  assert.equal(checkedResetReturn(reset, config, auth), reset);
  assert.equal(new URL(reset).searchParams.get("redirectTo"), new URL(target).href);
  assert.equal(new URL(reset).searchParams.size, 1);
});

test("checkedReturn: only Auth owns callback, including an escaped path or nested return", () => {
  for (const origin of [app, "https://other.example.test"]) {
    for (const path of ["/callback", "/callback?tab=x", "/callback/", "/%63allback"]) {
      assert.equal(check(origin + path), undefined);
      assert.equal(check(callbackPath(origin + path)), undefined);
    }
    assert.equal(check(origin + "/settings/profile"), origin + "/settings/profile");
  }
  assert.equal(check("/callback"), auth + "/callback");
});
test("checkedReturn: invitation and join have separate authorities and grammar", () => {
  const invite = "/accept-invitation/inv_1?email=one%40example.test";
  const join = `${app}/participant-portal/join/Alpha-42_`;
  const clean = `${auth}/accept-invitation/inv_1`;
  assert.equal(check(invite), clean);
  assert.equal(check(join), join);
  assert.equal(new URL(resetReturn(invite, config, auth)).searchParams.get("redirectTo"), clean);
  for (const bad of [invite + "&email=x", invite + "&other=value", invite + "#x", join + "?a", join + "#x",
    join + "?", join + "#", join + "/", join + "x".repeat(200), join.replace(app, "https://other.example.test"),
    join.replace("Alpha", "%41lpha"), join.replace("join/", "join/../join/"), `${auth}/callback?redirectTo=%2F`])
    assert.equal(check(bad), undefined, bad);
});

test("checkedReturn: no nested origin escape, duplicate query keys, encoded separators or callback recursion", () => {
  for (const bad of [undefined, 1, {}, "//evil.test", `${auth}/sign-out`, `${auth}/sign-in`, `${app}/api/auth/sign-out`,
    `${app}/a/%2e%2e/sign-in`, `${app}/%61uth/sign-out`, `${app}/%2fother`, `${app}/%255c`, `${app}/%FF`,
    `${app}/x#access_token=secret`, `${app}/x?to=ada%40example.test`, `${app}/x?%65mail=hidden`,
    `${app}/x?next=https%3A%2F%2Fexample.test`, `${app}/x?sort=%252F%252Fevil`,
    `${app}/x?api_key=credential`, `${app}/x?token=bad`, `${app}/x#email=a@example.test`,
    auth + callbackPath(`${app}/x#token=bad`),
    `${app}/x?next=//bad`, `${app}/x?k=a&%6b=b`, `${app}/x?x=%0A`, `${app}/x\\bad`, `${app}/x\n`,
    "https://user@app.example.test/", "https://@app.example.test/", "https://evil.example.test/",
    `${auth}/callback?redirectTo=abc`, `${auth}/callback?redirectTo=a&redirectTo=b`, `${auth}/callback?x=abc`,
    auth + callbackPath("https://evil.example.test/"), auth + callbackPath(auth + callbackPath(app))]) {
    assert.equal(check(bad), undefined, String(bad));
    assert.equal(resetReturn(bad, config, auth), `${auth}/reset-password`);
  }
});

test("cleanReset: only the Auth reset page with one checked return, never tokens or arbitrary query fields", () => {
  const url = `${auth}/reset-password`;
  for (const bad of [`${app}/reset-password`, `${auth}/sign-out`, `${url}#`, `${url}?token=bad`,
    `${url}?redirectTo=${app}&redirectTo=${app}`, `${url}?redirectTo=https://evil.test`,
    `${url}?redirectTo=${encodeURIComponent(url)}`, `${url}?redirectTo=${encodeURIComponent(auth + '/sign-out')}`])
    assert.equal(checkedResetReturn(bad, config, auth), undefined, bad);
  assert.equal(checkedResetReturn(url, config, auth), url);
});
