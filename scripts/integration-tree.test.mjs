import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { identify } from "./port-map.mjs";
import { checkPort, checkIntegration, checkResolution, checkSync } from "./integration-tree.mjs";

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

test("sync: review clean upstream changes even if the fork retains its own behavior", t => {
  const { dir, approval: { U, B }, I, tree, point } = graph(t);
  const Unext = point(tree(["new path", "journal.sql", "partner FK.sql", "sdk.ts", "cloud default.ts"]), U);
  const mergedTree = tree(["new path", "U ledger.sql", "literal[*]", "partner FK.sql", "sdk.ts"]);
  const merge = point(mergedTree, I, Unext);
  const result = tree(["new path", "U ledger.sql", "literal[*]", "partner FK.sql", "sdk.ts", "proof test.ts"]);
  const tip = point(result, merge);
  const pins = { Ulast: U, previous: I, fork: I, Unext, merge, tip, tree: result,
    upstreamPaths: Buffer.from("partner FK.sql\0sdk.ts\0cloud default.ts\0"),
    resultPaths: Buffer.from("proof test.ts\0partner FK.sql\0sdk.ts\0") };
  assert.equal(checkSync(dir, pins), result);
  for (const omitted of ["partner FK.sql", "sdk.ts", "cloud default.ts"]) {
    const upstreamPaths = Buffer.from(pins.upstreamPaths.toString().replace(omitted + "\0", ""));
    assert.throws(() => checkSync(dir, { ...pins, upstreamPaths }), /path coverage/);
  }
  assert.throws(() => checkSync(dir, { ...pins, resultPaths: pins.upstreamPaths }), /path coverage/);
  const rewritten = point(mergedTree, B);
  assert.throws(() => checkSync(dir, { ...pins, Unext: rewritten }), /upstream history/);
  assert.throws(() => checkSync(dir, { ...pins, previous: B }), /release ancestry/);
  assert.throws(() => checkSync(dir, { ...pins, fork: Unext }), /release ancestry/);
  assert.throws(() => checkSync(dir, { ...pins, Unext: U }), /upstream history/);
  assert.throws(() => checkSync(dir, { ...pins, merge: point(mergedTree, Unext, I) }), /merge parents/);
  assert.throws(() => checkSync(dir, { ...pins, tip: point(result, I, merge) }), /first-parent/);
  assert.throws(() => checkSync(dir, { ...pins, tip: point(mergedTree, merge) }), /tree/);
});
test("an approved F0 documents delta is separate from the historical F tree and still pins both merge parents", t => {
  const { dir, approval, I, point, tree, treeT } = graph(t);
  const fork = approval.F0;
  const F0 = point(tree(["old path", "journal.sql", "F-only\npath", "README.md"]), fork);
  const to = execFileSync("git", ["rev-parse", `${F0}:README.md`], { cwd: dir, encoding: "utf8" }).trim();
  const reviewed = { ...approval, F0, paths: Buffer.concat([approval.paths, Buffer.from("README.md\0")]),
    documents: [{ path: "README.md", from: "0".repeat(40), to, decision: "archive" }] };
  const next = point(treeT, F0, approval.T);
  assert.equal(identify(dir, fork, reviewed, next).revision, "I");
  assert.equal(identify(dir, fork, reviewed, approval.T).revision, "T");
  assert.throws(() => identify(dir, fork, reviewed, I), /parents/);
  assert.throws(() => identify(dir, fork, reviewed, point(treeT, F0, approval.U)), /parents/);
  assert.throws(() => identify(dir, fork, { ...reviewed, documents: [] }, next), /document review/);
  assert.throws(() => identify(dir, fork, { ...reviewed, documents: [{ ...reviewed.documents[0], to: fork }] }, next), /delta/);
  assert.throws(() => identify(dir, fork, { ...reviewed, documents: [{ ...reviewed.documents[0], decision: "publish" }] }, next), /disposition/);
});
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
