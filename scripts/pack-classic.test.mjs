import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packClassic } from "./pack-classic.mjs";

// Synthetic distribution bytes only. Typed consumers of both production
// tarballs live in attribution-consumer and widget/test/consumer.node.
function stage(t, name) {
  const dir = mkdtempSync(join(tmpdir(), "legacy-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, name), dist = join(source, "dist/classic"), out = join(dir, "out");
  mkdirSync(join(dist, "types"), { recursive: true });
  mkdirSync(out);
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: `@refref/${name}`, version: "2.0.0" }));
  for (const file of [`${name}.es.js`, `${name}.cjs`, `${name}.umd.js`, "types/index.d.ts", "types/index.d.cts"]) {
    writeFileSync(join(dist, file), `/* classic ${file} */`);
  }
  writeFileSync(join(source, `dist/${name}.umd.js`), "/* native */");
  return { source, dist, out };
}

for (const name of ["widget", "attribution-script"]) {
  test(`packedBrowser ${name}: only classic bytes, conditional types and reproducible private version`, t => {
    const { source, dist, out } = stage(t, name);
    mkdirSync(join(dist, "direct"));
    writeFileSync(join(dist, `direct/${name}.umd.js`), "/* direct origin */");
    const file = packClassic(source, out);
    const tar = (flags, ...args) => execFileSync("tar", [flags, file, ...args], { encoding: "utf8" });
    const manifest = JSON.parse(tar("-xOzf", "package/package.json"));
    assert.equal(manifest.private, true);
    assert.equal(manifest.name, `@refref/${name}`);
    assert.match(manifest.version, /^2\.0\.0-classic\.[a-f0-9]+$/);
    assert.equal(manifest.exports["."].import.types, "./dist/types/index.d.ts");
    assert.equal(manifest.exports["."].require.types, "./dist/types/index.d.cts");
    assert.equal(manifest.exports["./dist/*"], "./dist/*");
    assert.doesNotMatch(tar("-tzf"), /direct|\.map|node_modules/);
    for (const field of ["main", "module", "types"]) assert.match(tar("-xOzf", `package/${manifest[field].slice(2)}`), /classic/);
    assert.equal(tar("-xOzf", `package/dist/${name}.umd.js`), `/* classic ${name}.umd.js */`);
    const bits = readFileSync(file);
    assert.throws(() => packClassic(source, out), /empty/);
    rmSync(file);assert.deepEqual(readFileSync(packClassic(source, out)), bits);
    rmSync(file);writeFileSync(join(dist, `${name}.cjs`), "/* next */");
    assert.notEqual(packClassic(source, out), file);
  });
}

test("packedBrowser: reject symlinks, source maps, private declarations and identical native files", t => {
  const { source, dist, out } = stage(t, "widget");
  const bundle = join(dist, "widget.es.js");
  const declaration = join(dist, "types/index.d.ts");
  rmSync(bundle);symlinkSync("../widget.umd.js", bundle);
  assert.throws(() => packClassic(source, out), /regular/);
  rmSync(bundle);writeFileSync(bundle, "//# sourceMappingURL=inline");
  assert.throws(() => packClassic(source, out), /source map/);
  writeFileSync(bundle, "/* module */");
  writeFileSync(declaration, 'export type { Config } from "@refref/types";');
  assert.throws(() => packClassic(source, out), /private/);
  writeFileSync(declaration, "/* type */");
  writeFileSync(join(dist, "widget.umd.js"), "/* native */");
  assert.throws(() => packClassic(source, out), /native/);
  assert.deepEqual(readdirSync(out), []);
});
