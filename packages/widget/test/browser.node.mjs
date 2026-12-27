import assert from "node:assert/strict";
import test from "node:test";
import { apiOrigin, classicBase, referralCode } from "../src/lib/browser.ts";

test("same-origin F, explicitly installed F and direct B select exactly one endpoint", () => {
  const page = "https://shop.example";
  const direct = "https://old-api.example";
  assert.equal(classicBase(undefined, undefined, page, page), "https://shop.example/tracking");
  assert.equal(classicBase(undefined, direct, page, "https://assets.example"), direct);
  assert.equal(classicBase("https://partner.example/tracking/", direct, page, page), "https://partner.example/tracking");
  assert.equal(classicBase("/tracking", undefined, page, page), "https://shop.example/tracking");
  assert.equal(classicBase("http://127.0.0.1:3100", direct, page, page), "http://127.0.0.1:3100");
  assert.throws(() => classicBase(undefined, undefined, page, "https://assets.example"));
  assert.throws(() => classicBase(undefined, undefined, "http://shop.example", "http://shop.example"));
});

test("neither browser protocol sends credentials to a repaired or ambiguous base", () => {
  for (const value of ["", "//host", "https:////evil.example", "http://public.example", "http://192.168.0.1", "https://u@host", "https://a/b", "https://a/b/..", "https://a/?", "https://a#", "https://a\\@b", "https://a\n", "https://a/tracking?q=oops"]) {
    assert.throws(() => apiOrigin(value), value);
    assert.throws(() => classicBase(value, "https://old-api.example", "https://shop.example", null), value);
    assert.throws(() => classicBase(undefined, value, "https://shop.example", null), value);
  }
  assert.throws(() => classicBase("https://a//tracking", undefined, "https://shop.example", null));
  assert.throws(() => apiOrigin(undefined));
  assert.throws(() => apiOrigin("https://a/tracking"));
  assert.equal(apiOrigin("http://[::1]:3000"), "http://[::1]:3000");
});

test("F uses fresh query before cookie, never a Core handle, even with blocked or malformed cookies", () => {
  assert.equal(referralCode("?refcode=fresh&apiUrl=bad", () => { throw new Error("cookie denied"); }), "fresh");
  assert.equal(referralCode("?refref_handle=ignore", () => "a=1; refref-refcode=a%3Db"), "a=b");
  assert.equal(referralCode("?refref_handoff=ignore", () => "refref_handle=ignore"), undefined);
  assert.equal(referralCode("", () => "refref-refcode=%ZZ"), undefined);
  assert.equal(referralCode("", () => { throw new DOMException("blocked", "SecurityError"); }), undefined);
});
