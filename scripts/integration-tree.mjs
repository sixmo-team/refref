import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isUtf8 } from "node:buffer";

const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" };
const flags = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "--literal-pathspecs"];
export function git(cwd, ...args) {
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
  return checkedPaths(cwd, F0, T, reviewed);
}

function checkedPaths(cwd, from, to, reviewed) {
  const entries = paths(reviewed);
  const approved = new Set(entries);
  const changed = paths(git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", from, to, "--"));
  if (approved.size !== entries.length || approved.size !== changed.length || changed.some(p => !approved.has(p)))
    throw new Error("Git path coverage differs from approval");
  return approved;
}

// Subsequent updates are ordinary merges, not a second wholesale tree
// replacement. Trusted CI verifies the signed release and behavioral review
// first. Neither list can be inferred from the other: a resolved conflict may
// leave the local file unchanged, and an adaptation may add new tests.
export function checkSync(cwd, { Ulast, previous, fork, Unext, merge, tip, tree, upstreamPaths, resultPaths }) {
  for (const pin of [Ulast, previous, fork, Unext, merge, tip]) {
    if (line(cwd, "cat-file", "-t", oid(pin)) !== "commit") throw new Error("Invalid commit");
  }
  if (!ancestor(cwd, Ulast, previous) || !ancestor(cwd, previous, fork)) throw new Error("Wrong release ancestry");
  if (!ancestor(cwd, Ulast, Unext) || ancestor(cwd, Unext, fork)) throw new Error("No new linear upstream history");
  if (line(cwd, "rev-list", "--parents", "-n1", merge) !== `${merge} ${fork} ${Unext}`)
    throw new Error("Wrong sync merge parents");
  if (line(cwd, "rev-list", "--first-parent", `${fork}..${tip}`).split("\n").at(-1) !== merge)
    throw new Error("Sync merge not on first-parent chain");
  if (line(cwd, "rev-parse", `${tip}^{tree}`) !== oid(tree)) throw new Error("Unapproved sync tree");
  checkedPaths(cwd, Ulast, Unext, upstreamPaths);
  checkedPaths(cwd, fork, tip, resultPaths);
  return tree;
}

export function checkResolution(approved, streams, target) {
  const changed = new Set();
  for (const stream of streams) {
    for (const file of paths(stream)) {
      if (!approved.has(file)) throw new Error("Unexpected merge path");
      changed.add(file);
    }
  }
  // restore --staged --worktree rejects an unmerged path absent in T.
  // Derive both disjoint lists before changing the index, never from stage 3.
  const tree = new Set(paths(target));
  const restore = [], remove = [];
  for (const file of [...changed].sort()) (tree.has(file) ? restore : remove).push(`${file}\0`);
  return { restore: Buffer.from(restore.join("")), remove: Buffer.from(remove.join("")) };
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
  if (process.argv.length === 3 && process.argv[2] === "--sync") {
    const sync = JSON.parse(readFileSync(evidence + "approved-sync.json", "utf8"));
    if (line(cwd, "rev-parse", "refs/remotes/origin/main") !== sync.fork ||
        line(cwd, "rev-parse", "refs/remotes/upstream/main") !== sync.Unext || line(cwd, "rev-parse", "HEAD") !== sync.tip)
      throw new Error("Remote or candidate drift");
    checkSync(cwd, { ...sync, upstreamPaths: readFileSync(evidence + "approved-upstream.z"),
      resultPaths: readFileSync(evidence + "approved-result.z") });
    process.exit(0);
  }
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
    else if (["--resolution-remove", "--resolution-restore"].includes(mode) && head === approval.F0 &&
      line(cwd, "rev-parse", "MERGE_HEAD") === approval.T) {
      const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z"];
      const lists = checkResolution(approved, [git(cwd, ...diff, "--cached", approval.T, "--"),
        git(cwd, ...diff, approval.T, "--"), git(cwd, ...diff, "--diff-filter=U", "--")],
        git(cwd, "ls-tree", "-r", "--name-only", "-z", approval.T));
      process.stdout.write(mode === "--resolution-remove" ? lists.remove : lists.restore);
    } else throw new Error("Wrong Git phase or branch");
  }
}
