import { gzipSync } from "node:zlib";
import { build, defineConfig, loadEnv, mergeConfig, type Plugin, type UserConfig } from "vite";
import path from "node:path";
import ts from "typescript";
import { apiOrigin } from "./src/lib/browser";
import { widgetViteBase } from "./vite.shared";
import pkg from "./package.json" with { type: "json" };

/**
 * The size budget of the Widget bundle that host pages load (the UMD file
 * that `apps/assets` serves), in gzip kB. A larger production build fails.
 */
const budgetKB = 210;

function bundleBudget(): Plugin {
  return {
    name: "refref-widget-budget",
    apply: (_config, { mode }) => mode === "production" || mode === "classic-production",
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk" || !output.fileName.includes(".umd."))
          continue;
        const kB = gzipSync(output.code).length / 1024;
        if (kB > budgetKB)
          this.error(
            `Widget bundle budget: ${output.fileName} is ${kB.toFixed(1)} kB gzip (budget ${budgetKB} kB)`,
          );
      }
    },
  };
}

// Only public API types belong in a browser tarball. Expand the inferred
// config types rather than publishing imports of the private Zod package or
// maintaining a second copy of either wire contract.
function declarations(entry: string): string {
  const file = path.join(entry, "api.ts");
  const program = ts.createProgram([file], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    skipLibCheck: true,
    types: [],
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file)!;
  const types = source.statements.map((node) => {
    if (!ts.isImportDeclaration(node)) return node.getFullText(source);
    const imports = node.importClause?.namedBindings;
    if (!imports || !ts.isNamedImports(imports)) throw new Error("Expected public config types");
    return imports.elements.map(({ name }) => {
      const type = checker.getTypeAtLocation(name);
      const value = checker.typeToString(type, source,
        ts.TypeFormatFlags.InTypeAlias | ts.TypeFormatFlags.NoTruncation);
      if (value === "any" || value === name.text || value.includes("import("))
        throw new Error(`Could not resolve public Widget type ${name.text}`);
      return `export type ${name.text} = ${value};`;
    }).join("\n");
  });
  return `${types.join("\n")}\ndeclare global { interface Window { RefRef: RefRefClient | RefRefCommand[] } }\n`;
}

function distribution(entry: string, classic: boolean): Plugin {
  return {
    name: "widget-distribution",
    generateBundle(options) {
      if (options.format !== "es") return;
      this.emitFile({ type: "asset", fileName: "types/index.d.ts", source: declarations(entry) });
      const names = classic ? "LegacyInit, LegacyWidgetConfig" : "InitParams, RefRef, WidgetConfigType, WidgetConfigPatch";
      const exports = `RefRefClient, RefRefCommand, ${names}`;
      this.emitFile({
        type: "asset", fileName: "types/index.d.cts",
        source: `import type { ${exports} } from "./index.js" with { "resolution-mode": "import" };\nexport type { ${exports} };\n`,
      });
      if (!classic) return;
      this.emitFile({
        type: "asset", fileName: "package.json",
        source: JSON.stringify({
          name: pkg.name,
          private: true,
          version: `${pkg.version}-classic.0`,
          type: "module",
          main: "./widget.cjs",
          module: "./widget.es.js",
          types: "./types/index.d.ts",
          exports: {
            ".": {
              import: { types: "./types/index.d.ts", default: "./widget.es.js" },
              require: { types: "./types/index.d.cts", default: "./widget.cjs" },
            },
            "./dist/*": "./*",
          },
        }, null, 2),
      });
    },
  };
}

function widgetBuild(mode: string, classic: boolean, direct?: string): UserConfig {
  const entry = path.resolve(import.meta.dirname, classic ? "src/classic" : "src/widget");
  const plugins = [bundleBudget()];
  if (!direct) plugins.push(distribution(entry, classic));
  const env = loadEnv(mode, import.meta.dirname, ["VITE_ASSETS_URL", "CLASSIC_API_ORIGIN"]);
  const origin = env.CLASSIC_API_ORIGIN;
  if (classic && !direct && origin) {
    if (apiOrigin(origin) !== origin) throw new Error("Expected CLASSIC_API_ORIGIN without a path");
    plugins.push({
      name: "direct-classic-widget",
      async closeBundle() {
        await build({ ...widgetBuild(mode, true, origin), configFile: false, mode });
      },
    });
  }
  return mergeConfig(widgetViteBase(mode), {
    plugins,
    define: {
      __CLASSIC_API_ORIGIN__: JSON.stringify(direct) ?? "undefined",
      "import.meta.env.VITE_ASSETS_URL": JSON.stringify(env.VITE_ASSETS_URL) ?? "undefined",
    },
    build: {
      target: "esnext",
      lib: {
        entry: path.join(entry, "index.tsx"),
        name: classic ? "ClassicWidget" : "Widget",
        fileName: (format: string) => format === "cjs" ? "widget.cjs" : `widget.${format}.js`,
        formats: direct ? ["umd"] : ["es", "umd", "cjs"],
      },
      cssCodeSplit: false,
      outDir: direct ? "dist/classic/direct" : classic ? "dist/classic" : "dist",
      emptyOutDir: true,
      rolldownOptions: { treeshake: { moduleSideEffects: false } },
    },
  });
}

export default defineConfig(({ mode }) =>
  widgetBuild(mode.replace(/^classic-/, ""), mode.startsWith("classic-")),
);
