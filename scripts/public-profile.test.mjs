import test from "node:test";
import assert from "node:assert/strict";
import { classicOrigins, privateProfile, requireBuildProfile } from "../apps/core/scripts/public-profile.mjs";
import { gatewayHosts, stageSite } from "./gateway-config.mjs";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = {
  CORE_URL: "https://core.refref.test:4310", API_URL: "https://api.refref.test:4310",
  APP_URL: "https://app.refref.test:4310", AUTH_APP_URL: "https://auth.refref.test:4310",
  REFERRAL_HOST_URL: "https://refer.refref.test:4310", ASSETS_URL: "https://assets.refref.test:4310",
  PARTNER_ORIGIN: "https://partner.refref.test:4310", ENABLE_PASSWORD_AUTH: "true",
  DISABLE_SIGN_UP: "true", ENABLE_MAGIC_LINK_AUTH: "false", ENABLED_SOCIAL_AUTH: "",
  TRUSTED_ORIGINS: "https://app.refref.test:4310,https://auth.refref.test:4310",
};
const classic = { CLASSIC_REFER_ORIGIN: "https://classic-refer.refref.test:4310",
  CLASSIC_API_ORIGIN: "https://classic-api.refref.test:4310", CLASSIC_ASSETS_ORIGIN: "https://classic-assets.refref.test:4310" };

test("offlineWalk: separate local help origin, no catch-all SPA for source archives", () => {
  const runtime = { ...env, ...classic, DOCS_ORIGIN: "https://site.refref.test:4310" };
  const html = { auth: "<script>theme()</script>", app: "<script>theme()</script>" };
  const hosts = gatewayHosts(privateProfile(runtime), html);
  assert.ok(hosts.includes("server_name site.refref.test;") && hosts.includes("/srv/site;"));
  assert.ok(hosts.includes("location = /api/search") && hosts.includes("text/javascript mjs"));
  assert.ok(hosts.includes("location /source/ { return 404; }") && hosts.includes("/source/refref-[a-f0-9]{40}"));
  assert.ok(!gatewayHosts(privateProfile(env), html).includes("/srv/site;"));
  for (const origin of [env.APP_URL, classic.CLASSIC_API_ORIGIN, "https://docs.test/help", "https://docs.test:8080/;"])
    assert.throws(() => privateProfile({ ...runtime, DOCS_ORIGIN: origin }));
  assert.throws(() => requireBuildProfile(env, privateProfile(runtime)));
});
test("siteAdmission: no package graph or files needed without the optional site; bind site and discovery to the build", t => {
  const dir = mkdtempSync(join(tmpdir(), "refref-site-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  stageSite(privateProfile(env), dir, join(dir, "disabled"));
  assert.deepEqual(readdirSync(join(dir, "disabled")), []);
  const settings = { ...env, DOCS_ORIGIN: "https://site.test", REFREF_SOURCE_OFFER: "true" };
  const built = privateProfile(settings);
  const stage = () => stageSite(built, dir, join(dir, "export"));
  assert.throws(stage, /ENOENT/);
  mkdirSync(join(dir, "site/out"), { recursive: true });
  writeFileSync(join(dir, "site/out/index.html"), "public page");
  const permit = (origin, sourceAppOrigin) => writeFileSync(join(dir, "site/profile.json"), JSON.stringify({ origin, sourceAppOrigin }));
  permit("https://other.test", settings.APP_URL);
  assert.throws(stage, /differs/);
  permit(settings.DOCS_ORIGIN, null);
  assert.throws(stage, /differs/);
  permit(settings.DOCS_ORIGIN, settings.APP_URL);
  stage();
  assert.deepEqual(readdirSync(join(dir, "export")), ["index.html"]);
  assert.equal(readFileSync(join(dir, "export/index.html"), "utf8"), "public page");
  assert.throws(() => requireBuildProfile({ ...settings, REFREF_SOURCE_OFFER: "false" }, built));
});

test("authBuildParity: signup requires a distinct TLS test image and its matching runtime", () => {
  const settings = { ...env, REFREF_SIGNUP_FIXTURE: "true", DISABLE_SIGN_UP: "false" };
  const built = privateProfile(settings);
  assert.equal(requireBuildProfile(settings, built).methods.signUp, true);
  assert.throws(() => requireBuildProfile(settings, privateProfile(env)));
  assert.throws(() => requireBuildProfile(env, built));
  for (const change of [{ REFREF_SIGNUP_FIXTURE: undefined }, { DISABLE_SIGN_UP: "true" },
    { CORE_URL: "https://core.merchant.example" }, { REFREF_SIGNUP_FIXTURE: "1" }])
    assert.throws(() => privateProfile({ ...settings, ...change }));
});

test("private feature switches are build-bound; operator IDs never appear in the browser profile", () => {
  const ids = { CONSOLE_INVITE_PROJECT_ID: "only-core", CONSOLE_INVITE_PROGRAM_ID: "private-program" };
  const enabled = { ...env, REFREF_LOCAL_DIAGNOSTICS: "true", CONSOLE_INVITE_ENABLED: "true" };
  const built = privateProfile(enabled);
  assert.equal(requireBuildProfile({ ...enabled, ...ids }, built).diagnostics, true);
  assert.doesNotMatch(JSON.stringify(built), /only-core|private-program/);
  for (const settings of [env, enabled, { ...enabled, CONSOLE_INVITE_PROJECT_ID: "partial" },
    { ...env, ...ids }, { ...enabled, ...ids, REFREF_LOCAL_DIAGNOSTICS: "off" }])
    assert.throws(() => requireBuildProfile(settings, built));
});

test("threeOrigins: partial or colliding hosts and prefix URLs fail before a first client request", () => {
  assert.equal(classicOrigins(env), undefined);
  assert.deepEqual(classicOrigins({ ...env, ...classic }), {
    api: classic.CLASSIC_API_ORIGIN, refer: classic.CLASSIC_REFER_ORIGIN, assets: classic.CLASSIC_ASSETS_ORIGIN,
  });
  for (const key of Object.keys(classic)) {
    for (const value of ["", env.APP_URL, env.API_URL, "https://app.refref.test:4311", "https://other.invalid/",
      "https://other.invalid?a", "https://other.invalid#fragment", "http://api.test", "https://usr:pass@other.invalid",
      "https://host.test;return", "https://other.test/tracking", "https://*.test", "https://test.test.", "https://127.0.0.1"])
      assert.throws(() => classicOrigins({ ...env, ...classic, [key]: value }));
  }
  assert.throws(() => classicOrigins({ ...env, ...classic, CLASSIC_API_ORIGIN: classic.CLASSIC_REFER_ORIGIN }));
});

test("authBuildParity: runtime may neither change public origins nor relax authentication", () => {
  const runtime = { ...env, ...classic };
  const built = privateProfile(runtime);
  assert.equal(built.origins.partner, env.PARTNER_ORIGIN);
  assert.equal(built.origins.refer, env.REFERRAL_HOST_URL);
  assert.equal(built.classic.api, classic.CLASSIC_API_ORIGIN);
  assert.equal(requireBuildProfile(runtime, built).origins.api, env.API_URL);
  assert.deepEqual(privateProfile({ ...runtime, DATABASE_URL: "private", BETTER_AUTH_SECRET: "private" }), built);
  for (const [key, val] of Object.entries(runtime)) {
    const next = val.startsWith("https://") ? "https://other.refref.test" : val === "true" ? "false" : "true";
    assert.throws(() => requireBuildProfile({ ...runtime, [key]: next }, built));
  }
  assert.throws(() => requireBuildProfile(env, built));
  assert.throws(() => privateProfile({ ...env, CORE_URL: "https://user@unsafe.invalid" }));
  assert.throws(() => privateProfile({ ...env, ASSETS_URL: env.APP_URL }));
  assert.throws(() => privateProfile({ ...env, PARTNER_ORIGIN: `${env.PARTNER_ORIGIN}/` }));
});
