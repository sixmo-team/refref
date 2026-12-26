import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { checkIntegration, checkPort, git } from "./integration-tree.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const evidence = "/evidence/refref";
const app = "https://app.refref.test:4310";

// The reviewer signs the exact public file list, permissions, notices and
// archive outside the checkout. The stand retains the bytes actually served.
// This compares the two against the tested commit, never the working tree.
function reviewedArchive(cwd, { commit, tree }, approved) {
  if (!/^[\da-f]{40}$/.test(commit) || !/^[\da-f]{40}$/.test(tree) ||
      approved.commit !== commit || approved.tree !== tree ||
      approved.path !== `/source/refref-${commit}.tar` ||
      git(cwd, "rev-parse", `${commit}^{tree}`).toString().trim() !== tree)
    throw Error("Source offer targets another release");
  const source = git(cwd, "ls-tree", "-rz", tree);
  if (!isUtf8(source)) throw Error("Invalid source paths");
  const files = [];
  const required = new Set(["LICENSE", "packages/refref-better-auth/LICENSE", "apps/www/LICENSE",
    "README.md", "THIRD_PARTY_NOTICES", "Dockerfile", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
  const notices = git(cwd, "cat-file", "blob", `${commit}:THIRD_PARTY_NOTICES`).toString();
  const noticeLines = new Set(notices.split("\n"));
  for (const entry of source.toString().split("\0")) {
    if (!entry) continue;
    const [info, file] = entry.split("\t");
    if (file?.startsWith("docs/superpowers/")) continue;
    if (!file || /[\p{Cc}\\]/u.test(entry.slice(entry.indexOf("\t") + 1)) ||
        !/^100(?:644|755) blob [a-f0-9]{40}$/.test(info) ||
        /(?:^|\/)(?:\.env(?!\.example$)(?:\.|$)|\.npmrc$|\.superpowers\/|\.gitattributes$|secrets?\/|(?:node_modules|\.git)\/)|\.(?:pem|p12|key|sqlite3?|dump|bak)$/i.test(file))
      throw Error("Non-distributable entry in the source tree");
    if (!Object.hasOwn(approved.files, file) || approved.files[file] !== info)
      throw Error("Unapproved source file or mode");
    if (/\.(?:woff2?|otf|ttf)$/i.test(file) && !noticeLines.has(file))
      throw Error("Missing font notice");
    required.delete(file);
    files.push(file);
  }
  if (required.size || !notices.trim() || files.length !== Object.keys(approved.files).length ||
      approved.notices !== digest(notices) || approved.rightsReviewed !== true)
    throw Error("Incomplete source or rights review");
  const archive = git(cwd, "-c", "tar.umask=0002", "archive", "--format=tar", "--prefix=refref/", commit, "--", ...files);
  if (digest(archive) !== approved.sha256) throw Error("Downloaded source differs from the approved release");
  return archive;
}

export function checkSourceOffer(cwd, candidate, approved, downloaded) {
  if (!downloaded.equals(reviewedArchive(cwd, candidate, approved)))
    throw Error("Downloaded source differs from the approved release");
}

function reviewFor(candidate, approval, origin) {
  const approved = JSON.parse(approval);
  if (!["T", "I"].includes(candidate.revision) || approved.origin !== origin)
    throw Error("Unapproved source target");
  return approved;
}

function observation({ commit, tree, revision }, origin, approval, downloaded) {
  const path = `/source/refref-${commit}.tar`;
  return {
    kind: "source-download", commit, tree, revision, origin, path, url: origin + path,
    method: "GET", status: 200, redirected: false, credentials: "omit", challenged: false,
    byteLength: downloaded.length, sha256: digest(downloaded), approvalSha256: digest(approval),
  };
}

// The controller authenticates the rights decision before mounting it. Only
// its independent observer can sign a completed GET, never the candidate.
export function checkSourceDownload(cwd, candidate, approval, downloaded, { bytes, signature }, publicKey) {
  if (publicKey.asymmetricKeyType !== "ed25519" || !verify(null, bytes, publicKey, signature))
    throw Error("Invalid source observer signature");
  const approved = reviewFor(candidate, approval, app);
  if (!isDeepStrictEqual(JSON.parse(bytes), observation(candidate, app, approval, downloaded)))
    throw Error("Invalid source download observation");
  checkSourceOffer(cwd, candidate, approved, downloaded);
}

function mountedEvidence(dir) {
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(row => row.split(" "))
    .filter(row => row[4] === evidence || row[4]?.startsWith(`${evidence}/`));
  if (dir !== evidence || mounts.length !== 1 || mounts[0][4] !== evidence || !mounts[0][5].split(",").includes("ro"))
    throw Error("Read-only source evidence mount required");
  return name => {
    const path = join(dir, name);
    if (!lstatSync(path).isFile()) throw Error("Invalid source evidence file");
    return readFileSync(path);
  };
}

export function verifySourceEvidence(dir, candidate) {
  const read = mountedEvidence(dir);
  const key = "/etc/refref/source-observer.pub";
  if (!lstatSync(key).isFile()) throw Error("External observer key required");
  checkSourceDownload(process.cwd(), candidate, read("approved-source.json"), read("source.tar"),
    { bytes: read("source-download.json"), signature: read("source-download.sig") }, createPublicKey(readFileSync(key)));
}

// A loopback HTTP capture is useful for offline diagnostics, but cannot satisfy
// the release verifier. The isolated observer and verifier both pin app HTTPS.
export async function observeSourceDownload(cwd, candidate, approval, origin, ca) {
  const approved = reviewFor(candidate, approval, origin);
  const tls = origin === app;
  if (tls ? !Buffer.isBuffer(ca) || !ca.length : !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin))
    throw Error("Invalid source target");
  const target = new URL(origin);
  const expected = reviewedArchive(cwd, candidate, approved);
  const response = await new Promise((resolve, reject) => {
    const get = tls ? httpsGet : httpGet;
    get({
      hostname: "127.0.0.1", port: target.port || 80, path: approved.path, agent: false,
      servername: target.hostname, ca, rejectUnauthorized: true, signal: AbortSignal.timeout(30_000),
      headers: { host: target.host, "accept-encoding": "identity" },
    }, resolve).once("error", reject);
  });
  const { headers } = response;
  if (response.statusCode !== 200 || ["location", "www-authenticate", "proxy-authenticate", "content-range"]
    .some(name => Object.hasOwn(headers, name)) || (headers["content-encoding"] ?? "identity") !== "identity") {
    response.destroy();
    throw Error("A direct anonymous GET is required");
  }
  const downloaded = Buffer.allocUnsafe(expected.length);
  let length = 0;
  for await (const chunk of response) {
    if (chunk.length > downloaded.length - length) throw Error("Downloaded source exceeds the release size");
    length += chunk.copy(downloaded, length);
  }
  if (!response.complete || length !== expected.length || !downloaded.equals(expected))
    throw Error("Downloaded source differs from the approved release");
  return { downloaded, bytes: Buffer.from(JSON.stringify(observation(candidate, origin, approval, downloaded))) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== "--observe") throw Error("Expected --observe");
  const read = mountedEvidence(evidence);
  const cwd = process.cwd();
  const port = JSON.parse(read("approved-port.json"));
  port.paths = read("approved-port.z");
  const commit = git(cwd, "rev-parse", "HEAD").toString().trim();
  if (commit === port.T) checkPort(cwd, port);
  else checkIntegration(cwd, port, commit);
  const candidate = { commit, tree: port.treeT, revision: commit === port.T ? "T" : "I" };
  const approval = read("approved-source.json");
  const { withIsolation } = await import("./isolation.mjs");
  const result = await withIsolation({ project: `source-${randomUUID()}`, mail: "off", webhook: false }, async stand => {
    if (stand.origins.app !== app) throw Error("Unexpected isolated source target");
    const result = await observeSourceDownload(cwd, candidate, approval, app, readFileSync(stand.caFile));
    await stand.trace();
    return result;
  });
  // Trusted controller supplies a fresh archive fd, captures stdout verbatim
  // and signs only after successful exit and isolation teardown. No signing key here.
  writeFileSync(3, result.downloaded);
  process.stdout.write(result.bytes);
}
