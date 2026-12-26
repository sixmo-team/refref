import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { checkPort, checkIntegration, checkResolution } from "./integration-tree.mjs";

// A fresh object database only. Never change a real branch or checkout.
function graph(t) {
  const dir = mkdtempSync(join(tmpdir(), "refref-tree-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args, input = "") => execFileSync("git", args,
    { cwd: dir, input, env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" }).trim();
  git(["init", "-q", "--bare", "--object-format=sha1", "--template="]);
  function object(type, bytes) { return git(["hash-object", "-t", type, "-w", "--stdin"], bytes); }
  const blob = object("blob", "new");
  const tree = (paths, mode = "100644") => git(["mktree", "-z"], paths.map(p => `${mode} blob ${blob}\t${p}\0`).join(""));
  function point(root, ...parents) {
    const who = "Local Fixture <test@refref.invalid> 1000000000 +0000";
    return object("commit", `tree ${root}\n${parents.map(p => `parent ${p}\n`).join("")}author ${who}\ncommitter ${who}\n\nfixture\n`);
  }
  const B = point(tree(["old path"]));
  const F0 = point(tree(["old path", "journal.sql", "F-only\npath"]), B);
  const U = point(tree(["new path", "journal.sql"]), B);
  const treeT = tree(["new path", "U ledger.sql", "literal[*]"]);
  const T = point(treeT, U);
  const I = point(treeT, F0, T);
  const approval = { B, U, F0, T, treeT, paths: Buffer.from("old path\0new path\0F-only\npath\0U ledger.sql\0journal.sql\0literal[*]\0") };
  return { dir, approval, I, point, tree, treeT };
}

test("NUL path approval includes auto-merged journals, renamed and deleted files", t => {
  const { dir, approval } = graph(t);
  assert.equal(checkPort(dir, approval).size, 6);
  for (const omitted of ["journal.sql", "F-only\npath", "old path", "new path", "literal[*]"])
    assert.throws(() => checkPort(dir, { ...approval, paths: Buffer.from(approval.paths.toString().replace(omitted + "\0", "")) }), /path/);
  for (const extra of ["unreviewed\0", "journal.sql\0", "truncated"])
    assert.throws(() => checkPort(dir, { ...approval, paths: Buffer.concat([approval.paths, Buffer.from(extra)]) }), /path/);
  assert.throws(() => checkPort(dir, { ...approval, B: approval.U }), /base/);
  assert.throws(() => checkPort(dir, { ...approval, T: approval.F0 }), /ancestor|tree/);
});

test("a clean merge still fails with reversed parents, extra ancestry, stale code or changed execute bits", t => {
  const { dir, approval, I, point, tree, treeT } = graph(t);
  const { F0, T, U } = approval;
  assert.equal(checkIntegration(dir, approval, I), treeT);
  for (const wrong of [point(treeT, T, F0), point(treeT, F0, U, T), point(treeT, T), point(treeT, F0, U)])
    assert.throws(() => checkIntegration(dir, approval, wrong), /parent/);
  for (const root of [tree(["new path", "U ledger.sql", "literal[*]", "seed.js"]),
    tree(["new path", "U ledger.sql", "literal[*]"], "100755")])
    assert.throws(() => checkIntegration(dir, approval, point(root, F0, T)), /tree/);
});

test("resolution refuses an unreviewed index, worktree or unmerged entry before restore", () => {
  const known = new Set(["journal.sql", "conflict with space"]);
  assert.deepEqual(checkResolution(known, [Buffer.from("journal.sql\0conflict with space\0"), Buffer.from("journal.sql\0")]),
    Buffer.from("conflict with space\0journal.sql\0"));
  assert.throws(() => checkResolution(known, [Buffer.from("unknown\0")]));
  assert.throws(() => checkResolution(known, [Buffer.from("journal.sql")]));
  assert.throws(() => checkResolution(known, [Buffer.from([255,0])]));
});
