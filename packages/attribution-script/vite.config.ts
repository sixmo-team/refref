import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import dts from "vite-plugin-dts";
import pkg from "./package.json" with { type: "json" };

// The classic directory can also be packed on its own for existing root
// imports. Both distributions use the same bytes and no runtime dependencies.
function distribution(classic: boolean): Plugin {
  return {
    name: "attribution-distribution",
    generateBundle(options) {
      if (options.format !== "cjs") return;
      this.emitFile({
        type: "asset",
        fileName: "types/index.d.cts",
        source: `import type * as entry from "./index.js" with { "resolution-mode": "import" };
declare const attribution: typeof entry${classic ? ".default" : ""};
export = attribution;
`,
      });
      if (!classic) return;
      this.emitFile({
        type: "asset",
        fileName: "package.json",
        source: JSON.stringify({
          name: pkg.name,
          private: true,
          version: `${pkg.version}-classic.0`,
          type: "module",
          main: "./attribution-script.cjs",
          module: "./attribution-script.es.js",
          types: "./types/index.d.ts",
          exports: {
            ".": {
              import: { types: "./types/index.d.ts", default: "./attribution-script.es.js" },
              require: { types: "./types/index.d.cts", default: "./attribution-script.cjs" },
            },
            "./dist/*": "./*",
          },
        }, null, 2),
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const classic = mode.startsWith("classic-");
  const release = mode === "production" || mode === "classic-production";
  const entryRoot = classic ? "src/classic" : "src";
  const outDir = classic ? "dist/classic" : "dist";
  return {
    envDir: import.meta.dirname,
    resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
    plugins: [
      distribution(classic),
      dts({
        entryRoot,
        include: classic ? ["src/classic/index.ts"] : ["src/index.ts", "src/vite-env.d.ts"],
        outDirs: `${outDir}/types`,
        beforeWriteFile(filePath, content) {
          // Don't merge two incompatible Window declarations in the source
          // project or in a consumer that only uses the native entry.
          if (classic && filePath.endsWith("/index.d.ts")) {
            return { content: `${content}\ndeclare global { interface Window { RefRefAttribution: typeof RefRefAttribution } }\n` };
          }
        },
      }),
    ],
    build: {
      target: "esnext",
      lib: {
        entry: resolve(import.meta.dirname, entryRoot, "index.ts"),
        // Only the entry can claim the shared global; the UMD wrapper must not overwrite it.
        name: classic ? "RefRefClassicAttribution" : "RefRefNativeAttribution",
        fileName: (format) => format === "cjs" ? "attribution-script.cjs" : `attribution-script.${format}.js`,
        formats: ["es", "umd", "cjs"],
      },
      minify: release,
      cssCodeSplit: false,
      sourcemap: !release,
      outDir,
      emptyOutDir: true,
      rolldownOptions: {
        output: { exports: "auto" },
        treeshake: { moduleSideEffects: false },
      },
    },
  };
});
