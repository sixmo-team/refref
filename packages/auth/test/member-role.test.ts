import assert from "node:assert/strict";
import { it } from "vitest";
import { mayEditMember, singleRole } from "../src/member-role.js";

it("normalizes BA UI single-choice roles but not composite grants", () => {
  for (const role of ["owner", "admin", "member"]) {
    assert.equal(singleRole(role), role);
    assert.equal(singleRole([role]), role);
  }
  for (const other of [undefined, [], ["admin", "member"], "member,owner", "member ", ["admin", "admin"], ["x"], [["owner"]]])
    assert.equal(singleRole(other), undefined);
});

it("only an owner may affect ownership and no one bypasses self-leave", () => {
  assert.ok(mayEditMember("admin", "member", "admin", false));
  assert.ok(mayEditMember("admin", "admin", null, false));
  assert.ok(mayEditMember("owner", "admin", "owner", false));
  assert.ok(mayEditMember("owner", "owner", "member", true));
  for (const by of ["admin", "member", "owner,member", "unknown"]) {
    assert.ok(!mayEditMember(by, "owner", "admin", false));
    assert.ok(!mayEditMember(by, "owner", null, false));
    assert.ok(!mayEditMember(by, "member", "owner", false));
  }
  assert.ok(!mayEditMember("member", "member", "admin", true));
  assert.ok(!mayEditMember("owner", "member", "owner,member", false));
  assert.ok(!mayEditMember("owner", "owner", null, true));
});
