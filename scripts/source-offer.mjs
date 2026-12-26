import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./integration-tree.mjs";

// The reviewer signs the exact public file list, permissions, notices and
// archive outside the checkout. The stand retains the bytes actually served.
// This compares the two against the tested commit, never the working tree.
export function checkSourceOffer(cwd, { commit, tree }, approved, downloaded) {
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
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
  if (digest(downloaded) !== approved.sha256 ||
      !downloaded.equals(git(cwd, "-c", "tar.umask=0002", "archive", "--format=tar", "--prefix=refref/", commit, "--", ...files)))
    throw Error("Downloaded source differs from the approved release");
}

export function verifySourceEvidence(dir, candidate) {
  const approved = JSON.parse(readFileSync(join(dir, "approved-source.json"), "utf8"));
  checkSourceOffer(process.cwd(), candidate, approved, readFileSync(join(dir, "source.tar")));
}
