import assert from "node:assert/strict";
import { it } from "vitest";
import { historicalKey, partnerDestination } from "../src/partner/landing.js";

it("legacyCodes: existing vanity is not a request for a new code or a native slug", () => {
  for (const key of ["John-Doe", "AbC", "a".repeat(50), "a".repeat(51), "abc2345678"]) {
    assert.equal(historicalKey(` ${key} `, true), key.toLowerCase());
  }
  assert.equal(historicalKey("John-Doe", false), null);
  assert.equal(historicalKey("  AbC  ", false), "abc");
  assert.equal(historicalKey("health", false), "health");
  for (const bad of ["Kaa", "a/b", "abc%2Fdef", "a b", ""]) assert.equal(historicalKey(bad, true), null);
});

it("threeOrigins: noIdentityInLocation preserves only safe shop parameters and a single canonical code", () => {
  const host = "https://shop.test";
  const page = (path: string) => partnerDestination(host + path, [host], "abc");
  assert.equal(page("/?lang=ru#top"), host + "/?lang=ru&refcode=abc#top");
  assert.equal(page("/welcome?x=3&y=4#/route"), host + "/welcome?x=3&y=4&refcode=abc#/route");
  for (const path of ["/?NAME=hidden", "/?email", "/?participantId=1", "/?participant_id=1", "/?participant[id]=1",
    "/?to=elsewhere", "/?refcode=abc&refcode=other", "/?refref_handoff=t", "/?access_token=secret",
    "/?%65mail=unknown", "/?%2565mail=unknown", "/?q=ada%40example.test", "/#email=private", "/#?to=away",
    "/#account?Name=x", "/?lang=ru%26email%3Da", "/?x=%ZZ", "/?x=%0A", "/?x=token%3D%252F"])
    assert.equal(page(path), null, path);
  for (const value of ["http://shop.test/", "https://other.test", "javascript:void(0)", "https://user@shop.test/",
    "//shop.test/", "https://shop.test/" + "a".repeat(2050), null, ""])
    assert.equal(partnerDestination(value, [host, "http://shop.test"], "abc"), null);
  assert.equal(partnerDestination("http://localhost:3003", ["http://localhost:3003"], "abc"),
    "http://localhost:3003/?refcode=abc");
});
