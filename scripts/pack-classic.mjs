// Post-admission only. Package the already-built, unbound classic profiles.
// Never run a package manager, a lifecycle hook or a script from the input.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const packages = ["attribution-script", "widget"];
const root = realpathSync(join(import.meta.dirname, ".."));

function destination(target) {
  const dir = realpathSync(target);
  if (dir === root || dir.startsWith(root + sep) || readdirSync(dir).length)
    throw new Error("Expected an empty directory outside the project");
  return dir;
}

function bytes(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || !stat.size || stat.size > 4 * 1024 * 1024) throw new Error("Expected a regular release file");
  return readFileSync(path);
}

export function packClassic(source, output) {
  const dir = destination(output);
  const pkg = JSON.parse(bytes(join(source, "package.json")));
  const name = packages.find(value => pkg.name === `@refref/${value}`);
  if (!name || !/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error("Unexpected package");
  const base = join(realpathSync(source), "dist/classic");
  if (realpathSync(base) !== base || realpathSync(join(base, "types")) !== join(base, "types"))
    throw new Error("Expected regular distribution directories");
  const stage = mkdtempSync(join(dir, ".staging-"));
  try {
    const dest = join(stage, "package/dist");
    mkdirSync(join(dest, "types"), { recursive: true });
    const digest = createHash("sha256");
    // Do not leak the separately-built B host binding under direct/ or copy
    // build-time manifests. Legacy ./dist imports address these exact bytes.
    const files = [`${name}.cjs`, `${name}.es.js`, `${name}.umd.js`, "types/index.d.ts", "types/index.d.cts"];
    for (const file of files) {
      const data = bytes(join(base, file));
      if (data.includes("sourceMappingURL=")) throw new Error("Unexpected source map");
      if (file.startsWith("types/") && /@refref\/|node_modules|\.\.\//.test(data)) throw new Error("Unexpected private declaration");
      if (file.endsWith(".umd.js") && data.equals(bytes(join(base, "..", file)))) throw new Error("Identical native bundle");
      digest.update(`${file}:${data.length}:`).update(data);
      writeFileSync(join(dest, file), data);
    }
    const version = `${pkg.version}-classic.${digest.digest("hex").slice(0, 20)}`;
    const main = `./dist/${name}.cjs`, module = `./dist/${name}.es.js`, types = "./dist/types/index.d.ts";
    const manifest = {
      name: pkg.name, version, private: true, type: "module", main, module, types,
      exports: {
        ".": { import: { types, default: module }, require: { types: "./dist/types/index.d.cts", default: main } },
        "./dist/*": "./dist/*",
      },
    };
    writeFileSync(join(stage, "package/package.json"), JSON.stringify(manifest));
    const archive = `refref-${name}-${version}.tgz`;
    execFileSync("tar", ["--sort=name", "--format=ustar", "--mtime=@0", "--mode=u+rwX,go+rX", "--owner=0", "--group=0",
      "--numeric-owner", "-czf", archive, "package"], { cwd: stage, env: { PATH: process.env.PATH, LC_ALL: "C" } });
    renameSync(join(stage, archive), join(dir, archive));
    return join(dir, archive);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error("Usage: node scripts/pack-classic.mjs <empty-directory>");
  const dir = destination(process.argv[2]);
  const stage = mkdtempSync(join(dir, ".pair-"));
  try {
    const built = packages.map(name => {
      const folder = join(stage, name);
      mkdirSync(folder);
      return packClassic(join(root, "packages", name), folder);
    });
    for (const file of built) renameSync(file, join(dir, file.split(sep).at(-1)));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
