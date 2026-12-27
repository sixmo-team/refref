import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Only operate on a disposable `pnpm deploy --prod` result before COPY.
const specifications = ["openapi.yaml", "partner-openapi.yaml", "classic-openapi.yaml"];
const scripts = {
  core: ["bootstrap.mjs", "listeners.mjs", "private-env.mjs", "private.mjs", "public-profile.mjs"],
  api: [], refer: [], coredb: ["migrate.mjs"],
};

export function cleanDeployment(directory, service) {
  const root = realpathSync(directory);
  if (!Object.hasOwn(scripts, service) || JSON.parse(readFileSync(join(root, "package.json"))).name !== `@refref/${service}`)
    throw new Error("Unexpected deployment");
  const links = [];
  function visit(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = entry.name;
      const file = join(path, name);
      if ((path === root && !["package.json", "node_modules", "dist", "scripts", "LICENSE",
          service === "coredb" ? "drizzle" : "", service === "coredb" ? "partner-drizzle" : "",
          ...(service === "api" ? specifications : [])].includes(name)) ||
          (path === join(root, "scripts") && !scripts[service].includes(name)) ||
          /^(?:\.modules\.yaml|\.npmrc|\.pnpm-workspace-state-v1\.json|\.env(?:\..*)?)$|\.map$/.test(name) ||
          (/\/node_modules\/@refref\/[^/]+$/.test(path) && /^(src|tests?|scripts|drizzle|partner-drizzle)$/.test(name)) ||
          (path.endsWith("/node_modules/@refref/referral/dist") && (name === "transfer" || /^seed\./.test(name)))) {
        rmSync(file, { recursive: true });
      } else if (entry.isSymbolicLink()) {
        links.push(file);
      } else if (entry.isDirectory()) {
        visit(file);
      } else if (!entry.isFile()) {
        throw new Error("Special file in deployment");
      } else if (name === "package.json" && (path === root || /\/node_modules\/@refref\/[^/]+$/.test(path))) {
        const pkg = JSON.parse(readFileSync(file, "utf8"));
        delete pkg.scripts;
        delete pkg.devDependencies;
        delete pkg.exports?.["./seed"];
        // Never mutate a hardlinked store entry in place.
        rmSync(file);
        writeFileSync(file, JSON.stringify(pkg), { flag: "wx" });
      }
    }
  }
  visit(root);
  for (const link of links) {
    if (!realpathSync(link).startsWith(root + sep)) throw new Error("Deployment symlink escapes image");
  }
  const required = ["node_modules", ...scripts[service].map(file => `scripts/${file}`)];
  if (service !== "coredb") required.push("dist/app.js", "dist/env.js", "dist/index.js");
  if (service === "api") required.push(...specifications);
  if (service === "coredb") required.push("drizzle/meta/_journal.json", "partner-drizzle/meta/_journal.json");
  for (const path of required) {
    const entry = lstatSync(join(root, path));
    if (!(path === "node_modules" ? entry.isDirectory() : entry.isFile())) throw new Error("Incomplete deployment");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const service of Object.keys(scripts)) cleanDeployment(`/tmp/deployed/${service}`, service);
}
