import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkSourceDownload, checkSourceOffer, observeSourceDownload, verifySourceEvidence } from "./source-offer.mjs";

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
  return { validate, files, bundle, original, reviewed, cwd, candidate: { commit, tree, revision: "T" } };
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

test("sourceOffer: anonymous GET must return the entire reviewed archive directly", async t => {
  const { cwd, candidate, reviewed, original } = release(t);
  const requests = [];
  let reply;
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, headers: req.headers });
    const [status, headers, body] = reply;
    res.writeHead(status, headers);
    res.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const host = `127.0.0.1:${server.address().port}`;
  const origin = `http://${host}`;
  const approval = Buffer.from(JSON.stringify({ ...reviewed, origin }));
  const observe = (target = origin, review = approval) => observeSourceDownload(cwd, candidate, review, target);

  for (const change of [{ origin: `${origin}/other` }, { path: `${reviewed.path}?token=x` },
    { origin: `http://guest@${host}` }, { origin: `http://${host}#other` }]) {
    const review = Buffer.from(JSON.stringify({ ...reviewed, origin, ...change }));
    await assert.rejects(observe(change.origin ?? origin, review), /target|release/);
  }
  await assert.rejects(observe(origin, Buffer.from(JSON.stringify({ ...reviewed, origin: "https://app.refref.test:4310" }))), /target/);
  assert.equal(requests.length, 0);

  reply = [200, {}, original];
  const { bytes, downloaded } = await observe();
  assert.deepEqual(downloaded, original);
  assert.deepEqual(JSON.parse(bytes), {
    kind: "source-download", ...candidate, origin, path: reviewed.path, url: origin + reviewed.path,
    method: "GET", status: 200, redirected: false, credentials: "omit", challenged: false,
    byteLength: original.length, sha256: reviewed.sha256, approvalSha256: digest(approval),
  });
  const changed = Buffer.from(original);
  changed[512] ^= 1;
  const failures = [
    [404, {}, original], [401, { "www-authenticate": "Basic" }, original],
    [200, { "www-authenticate": "Basic" }, original], [302, { location: "/login" }, original],
    [206, {}, original], [200, { "content-range": `bytes 0-${original.length - 1}/*` }, original],
    [200, {}, original.subarray(512)], [200, {}, changed], [200, {}, Buffer.concat([original, original])],
  ];
  for (reply of failures) await assert.rejects(observe(), /anonymous GET|Downloaded source/);
  assert.equal(requests.length, failures.length + 1);
  for (const request of requests) {
    assert.equal(request.method, "GET");
    assert.equal(request.path, reviewed.path);
    assert.equal(request.headers.host, host);
    for (const name of ["authorization", "cookie", "proxy-authorization", "range", "x-api-key"])
      assert.equal(request.headers[name], undefined);
  }
});

test("sourceOffer: an independent signed observation must bind the candidate, review, request and retained bytes", t => {
  const { cwd, candidate, reviewed, original } = release(t);
  const origin = "https://app.refref.test:4310";
  const approval = Buffer.from(JSON.stringify({ ...reviewed, origin }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const receipt = {
    kind: "source-download", ...candidate, origin, path: reviewed.path, url: origin + reviewed.path,
    method: "GET", status: 200, redirected: false, credentials: "omit", challenged: false,
    byteLength: original.length, sha256: reviewed.sha256, approvalSha256: digest(approval),
  };
  function signed(doc, key = privateKey) {
    const bytes = Buffer.from(JSON.stringify(doc));
    return { bytes, signature: sign(null, bytes, key) };
  }
  const check = (envelope, body = original, review = approval) =>
    checkSourceDownload(cwd, candidate, review, body, envelope, publicKey);
  const good = signed(receipt);
  check(good);
  assert.throws(() => verifySourceEvidence(cwd, candidate), /mount/);
  assert.throws(() => check(signed(reviewed)), /observation/);
  assert.throws(() => check(signed(receipt, generateKeyPairSync("ed25519").privateKey)), /signature/);
  assert.throws(() => check({ ...good, bytes: Buffer.concat([good.bytes, Buffer.from("\n")]) }), /signature/);
  assert.throws(() => check(good, original.subarray(512)), /observation/);
  assert.throws(() => check(good, original, Buffer.concat([approval, Buffer.from("\n")])), /observation/);
  for (const change of [
    { commit: "a".repeat(40) }, { tree: "b".repeat(40) }, { revision: "I" },
    { origin: "https://auth.refref.test:4310" }, { path: "/source/latest.tar" }, { url: `${receipt.url}?key=x` },
    { method: "HEAD" }, { status: 404 }, { status: 206 }, { credentials: "include" }, { challenged: true },
    { redirected: true }, { byteLength: original.length - 1 }, { sha256: "a".repeat(64) }, { cookie: "session" },
  ]) assert.throws(() => check(signed({ ...receipt, ...change })), /observation/);
  const other = "http://127.0.0.1:4310";
  const otherReview = Buffer.from(JSON.stringify({ ...reviewed, origin: other }));
  assert.throws(() => check(signed({ ...receipt, origin: other, url: other + reviewed.path,
    approvalSha256: digest(otherReview) }), original, otherReview), /target/);
  const wrong = original.subarray(512);
  assert.throws(() => check(signed({ ...receipt, byteLength: wrong.length, sha256: digest(wrong) }), wrong), /Downloaded source/);
});
