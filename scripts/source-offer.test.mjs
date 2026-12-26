import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkSourceOffer } from "./source-offer.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const font = "packages/ui/src/styles/fonts/Example.woff2";
function release(t, change = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "source-offer-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (args, input = "") => execFileSync("git", args,
    { cwd, input, env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } });
  git(["init", "-q", "--bare", "--object-format=sha1", "--template="]);
  const object = (type, data) => git(["hash-object", "-w", "-t", type, "--stdin"], data).toString().trim();
  const source = {
    "LICENSE": "AGPL", "apps/www/LICENSE": "AGPL", "packages/refref-better-auth/LICENSE": "MIT",
    "README.md": "offline", "THIRD_PARTY_NOTICES": `Example (OFL)\n${font}\n`, [font]: "font",
    "Dockerfile": "build", "pnpm-lock.yaml": "lock", "pnpm-workspace.yaml": "workspace",
    "package.json": "{}", "apps/app/main file.ts": "code", "docs/superpowers/reports/private": "audit", ...change,
  };
  for (const [path, data] of Object.entries(source))
    git(["update-index", "--add", "--cacheinfo", "100644", object("blob", data), path]);
  const tree = git(["write-tree"]).toString().trim();
  const who = "Local test <test@refref.invalid> 1000000000 +0000";
  const commit = object("commit", `tree ${tree}\nauthor ${who}\ncommitter ${who}\n\nrelease\n`);
  const files = Object.fromEntries(git(["ls-tree", "-rz", tree]).toString().split("\0").filter(Boolean)
    .map(row => row.split("\t").reverse()).filter(([file]) => !file.startsWith("docs/superpowers/")));
  const bundle = (...paths) => git(["archive", "--format=tar", "--prefix=refref/", commit, "--", ...paths]);
  const original = bundle(...Object.keys(files));
  const reviewed = { commit, tree, path: `/source/refref-${commit}.tar`, files, rightsReviewed: true,
    sha256: digest(original), notices: digest(source["THIRD_PARTY_NOTICES"]) };
  const validate = (overrides = {}, data = original) =>
    checkSourceOffer(cwd, { commit, tree }, { ...reviewed, ...overrides }, data);
  return { validate, files, bundle, original };
}

test("sourceOffer: only the reviewed bytes of this release, not a generic upstream or a worktree", t => {
  const { validate, original, files, bundle } = release(t);
  assert.ok(original.includes("refref/apps/app/main file.ts"));
  assert.equal(original.includes("reports/private"), false);
  validate();
  for (const change of [{ path: "https://example.test/" }, { rightsReviewed: false }, { commit: "b".repeat(40) },
    { tree: "b".repeat(40) }, { sha256: "b".repeat(64) }, { notices: "b".repeat(64) }]) assert.throws(() => validate(change));
  const { Dockerfile, ...omitted } = files;
  assert.ok(Dockerfile);
  const withoutBuild = bundle(...Object.keys(omitted));
  assert.throws(() => validate({ files: omitted, sha256: digest(withoutBuild) }, withoutBuild), /Unapproved source/);
  for (const wrong of [bundle(), withoutBuild, original.subarray(512)])
    assert.throws(() => validate({ sha256: digest(wrong) }, wrong), /Downloaded source/);
});

test("sourceOffer: do not distribute credential files or omit a notice even in a reviewed archive", t => {
  for (const file of [".env", "apps/core/.env.local", "ops/secrets/db", "cert.pem", ".gitattributes"]) {
    const { validate } = release(t, { [file]: "not a credential" });
    assert.throws(() => validate(), /Non-distributable/);
  }
  assert.throws(() => release(t, { THIRD_PARTY_NOTICES: "a generic OFL statement" }).validate(), /Missing font notice/);
});
