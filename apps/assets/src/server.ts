/**
 * A small static server for the files that `scripts/build.ts` writes to
 * `public/`, for local development and containers. It serves the bundles
 * and their aliases with CORS, the app page of the Widget at `/app/widget`,
 * and the response headers of `public/_headers`. Node runs this file
 * directly: `node src/server.ts`.
 */
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { extname, join, resolve } from "node:path";
import { deliver, nodeFile } from "./paths.ts";

const publicDir = resolve(import.meta.dirname, "..", "public");

const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

type HeaderRule = { pattern: RegExp; headers: Record<string, string> };

/**
 * The rules of `public/_headers`. Each line without indent is a path
 * pattern, where `*` matches any text; each indented `Name: value` line below
 * it is a header of the paths that match.
 */
function parseHeaderRules(text: string) {
  const rules: HeaderRule[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      const pattern = line
        .trim()
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
      rules.push({ pattern: new RegExp(`^${pattern}$`), headers: {} });
      continue;
    }
    const rule = rules.at(-1);
    const colon = line.indexOf(":");
    if (rule && colon > 0)
      rule.headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return rules;
}

let headerRules: { file: string; mtimeMs: number; rules: HeaderRule[] } | undefined;

/**
 * The headers of `public/_headers` for `path`. The file is parsed again only
 * after a build changes it.
 */
async function headersFor(root: string, path: string) {
  const file = join(root, "_headers");
  const info = await stat(file);
  if (headerRules?.file !== file || headerRules.mtimeMs !== info.mtimeMs)
    headerRules = {
      file,
      mtimeMs: info.mtimeMs,
      rules: parseHeaderRules(await readFile(file, "utf8")),
    };
  const headers: Record<string, string> = {};
  for (const rule of headerRules.rules)
    if (rule.pattern.test(path)) Object.assign(headers, rule.headers);
  return headers;
}

export async function nodeAsset(
  request: Pick<IncomingMessage, "url" | "method" | "headers">,
  root = publicDir,
) {
  // Match the raw target before URL normalization can turn a dot segment,
  // encoded separator, or a second leading slash into a different route.
  const path = request.url?.split("?", 1)[0] ?? "";
  return deliver(request.method, nodeFile(path), request.headers["if-none-match"], async (target) => {
    const file = join(root, target);
    let info;
    try {
      info = await stat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 404;
      throw error;
    }
    if (!info.isFile()) return 404;
    return {
      bytes: await readFile(file),
      headers: {
        ...(target.startsWith("/app/") ? await headersFor(root, path) : {}),
        "Content-Type": contentTypes[extname(target)] ?? "application/octet-stream",
        "Last-Modified": info.mtime.toUTCString(),
      },
    };
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3005);
  const host = process.env.HOST ?? "0.0.0.0";
  createServer((request, response) => {
    nodeAsset(request).then(({ status, headers, body }) => {
      response.writeHead(status, headers).end(body);
    }).catch(() => {
      console.error("Asset request failed");
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  }).listen(port, host, () => {
    console.log("RefRef assets server listening");
  });
}
