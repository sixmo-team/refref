import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isUtf8 } from "node:buffer";

const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" };
const flags = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "--literal-pathspecs"];
function git(cwd, ...args) {
  return execFileSync("git", [...flags, ...args], { cwd, env, maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "pipe"] });
}
function line(cwd, ...args) { return git(cwd, ...args).toString().trim(); }
function oid(value) {
  if (!/^[a-f0-9]{40}$/.test(value)) throw new Error("Unpinned Git object");
  return value;
}
function ancestor(cwd, first, last) {
  const child = spawnSync("git", [...flags, "merge-base", "--is-ancestor", first, last], { cwd, env });
  if (![0, 1].includes(child.status)) throw new Error("Unverifiable ancestry");
  return child.status === 0;
}
function paths(bytes) {
  if (!Buffer.isBuffer(bytes) || !isUtf8(bytes) || (bytes.length && bytes.at(-1) !== 0)) throw new Error("Invalid path stream");
  if (!bytes.length) return [];
  const list = bytes.toString().slice(0, -1).split("\0");
  if (list.some(p => p.split("/").some(component => !component || component === "." || component === "..")))
    throw new Error("Invalid relative path");
  return list;
}

// The independently reviewed list is an input. A current diff never grants
// approval for itself, not even when Git happened to merge it cleanly.
export function checkPort(cwd, { F0, B, U, T, treeT, paths: reviewed }) {
  for (const pin of [F0, B, U, T]) {
    if (line(cwd, "cat-file", "-t", oid(pin)) !== "commit") throw new Error("Invalid commit");
  }
  if (line(cwd, "rev-parse", `${T}^{tree}`) !== oid(treeT)) throw new Error("Unapproved port tree");
  if (!ancestor(cwd, U, T) || ancestor(cwd, F0, T)) throw new Error("Wrong port ancestry");
  if (line(cwd, "merge-base", "--all", F0, T) !== B) throw new Error("Unapproved merge base");
  const entries = paths(reviewed);
  const approved = new Set(entries);
  const changed = paths(git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", F0, T, "--"));
  if (approved.size !== entries.length || approved.size !== changed.length || changed.some(p => !approved.has(p)))
    throw new Error("Port path coverage differs from approval");
  return approved;
}

export function checkResolution(approved, streams) {
  const changed = new Set();
  for (const stream of streams) {
    for (const file of paths(stream)) {
      if (!approved.has(file)) throw new Error("Unexpected merge path");
      changed.add(file);
    }
  }
  return Buffer.from([...changed].sort().map(p => `${p}\0`).join(""));
}

export function checkIntegration(cwd, approval, commit) {
  checkPort(cwd, approval);
  const { F0, T, treeT } = approval;
  if (line(cwd, "rev-list", "--parents", "-n1", oid(commit)) !== `${commit} ${F0} ${T}`) throw new Error("Wrong merge parents");
  if (line(cwd, "rev-parse", `${commit}^{tree}`) !== treeT) throw new Error("Merge tree differs from tested tree");
  git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--exit-code", "--quiet", T, commit, "--");
  return treeT;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Run from the trusted CI image after signature verification, with a clean
  // clone, freshly observed remote refs and an external read-only mount.
  const cwd = process.cwd();
  const evidence = "/evidence/refref/";
  const approval = JSON.parse(readFileSync(evidence + "approved-port.json", "utf8"));
  approval.paths = readFileSync(evidence + "approved-port.z");
  if (line(cwd, "rev-parse", "refs/remotes/origin/main") !== approval.F0 ||
      line(cwd, "rev-parse", "refs/remotes/upstream/main") !== approval.U) throw new Error("Remote drift");
  const head = line(cwd, "rev-parse", "HEAD");
  const mode = process.argv[2];
  if (process.argv.length !== 3) throw new Error("Specify one phase");
  if (mode === "--integration") {
    checkIntegration(cwd, approval, head);
  } else {
    const approved = checkPort(cwd, approval);
    if (mode === "--port" && head === approval.T) process.exitCode = 0;
    else if (mode === "--resolution" && head === approval.F0 && line(cwd, "rev-parse", "MERGE_HEAD") === approval.T) {
      const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z"];
      process.stdout.write(checkResolution(approved, [git(cwd, ...diff, "--cached", approval.T, "--"),
        git(cwd, ...diff, approval.T, "--"), git(cwd, ...diff, "--diff-filter=U", "--")]));
    } else throw new Error("Wrong Git phase or branch");
  }
}
