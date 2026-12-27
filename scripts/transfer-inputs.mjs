import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { extract } from "../packages/referral/src/transfer/preflight.ts";

// Export the pinned migration evidence only. No Git objects, build trees,
// deployment configuration with credentials or mutable source connections.
const roots = ["B", "F", "U"];
export function exportInputs(dir) {
  dir = resolve(dir);
  const checked = roots.map(root => extract(root));
  mkdirSync(dir, { mode: 0o700 }); // no overlay on an existing inventory
  const directories = new Set([dir]);
  for (const [i, source] of checked.entries()) {
    for (const [path, content] of Object.entries(source.files)) {
      const target = join(dir, roots[i], path);
      const parent = dirname(target);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      for (let d = parent; !directories.has(d); d = dirname(d)) directories.add(d);
      writeFileSync(target, content, { flag: "wx", mode: 0o444 });
      chmodSync(target, 0o444);
    }
  }
  for (const path of [...directories].reverse()) chmodSync(path, 0o555);
  return checked.map(({ sha, tree }) => ({ sha, tree }));
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw Error("Specify a new private export directory or --verify");
  if (process.argv[2] === "--verify") {
    for (const root of roots) extract(root);
  } else console.log(JSON.stringify(exportInputs(process.argv[2])));
}
