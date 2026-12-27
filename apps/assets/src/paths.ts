const aliases = new Map<string, string>();
for (const name of ["widget", "attribution"]) {
  const file = `/${name}.v1.js`;
  for (const path of [file, `/${name}.js`, `/${name}.latest.js`, `/scripts/${name}.js`]) {
    aliases.set(path, file);
  }
}

/** Root paths on the classic Worker; never expose its direct subdirectory. */
export function classicFile(path: string) {
  if (path === "/widget.classic.v1.js") return "/widget.v1.js";
  if (path === "/attribution.classic.v1.js") return "/attribution.v1.js";
  return aliases.get(path);
}

/** Only canonical build paths, never a request-supplied filesystem path. */
export function nodeFile(path: string) {
  if (path.startsWith("/classic/direct/")) {
    const file = classicFile(path.slice("/classic/direct".length));
    return file === "/widget.v1.js" ? `/classic/direct${file}` : undefined;
  }
  if (path.startsWith("/classic/")) {
    const file = classicFile(path.slice("/classic".length));
    return file && `/classic${file}`;
  }
  if (path === "/app/widget") return "/app/widget.html";
  if (/^\/app\/[a-zA-Z0-9][\w.-]*\.(?:html|js|css|svg|png|ico|woff2)$/.test(path)) return path;
  return aliases.get(path);
}

type Asset = {
  bytes: Uint8Array<ArrayBuffer>;
  headers?: Record<string, string>;
};

/** Both runtimes validate exactly the bytes they send. Last-Modified alone
 * cannot distinguish two builds written during the same second. */
export async function deliver(
  method: string | undefined,
  file: string | undefined,
  ifNoneMatch: string | null | undefined,
  load: (file: string) => Promise<Asset | 404 | 502>,
) {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "ETag",
    "Cache-Control": "no-cache",
  };
  function result(status: number, body?: Asset["bytes"]) {
    return { status, headers, body };
  }
  if (!file) return result(404);
  if (method === "OPTIONS") {
    headers["Access-Control-Allow-Methods"] = "GET, HEAD, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "If-None-Match, If-Modified-Since";
    return result(204);
  }
  if (method !== "GET" && method !== "HEAD") {
    headers.Allow = "GET, HEAD, OPTIONS";
    return result(405);
  }

  const asset = await load(file);
  if (typeof asset === "number") return result(asset);
  Object.assign(headers, asset.headers);
  if (file.endsWith(".js")) headers["Content-Type"] = "text/javascript; charset=utf-8";
  const hash = await crypto.subtle.digest("SHA-256", asset.bytes);
  const tag = `"${btoa(String.fromCharCode(...new Uint8Array(hash)))}"`;
  headers.ETag = tag;
  if (ifNoneMatch === "*" || ifNoneMatch?.split(",").some((value) => value.trim().replace(/^W\//, "") === tag)) {
    return result(304);
  }
  headers["Content-Length"] = String(asset.bytes.byteLength);
  return result(200, method === "HEAD" ? undefined : asset.bytes);
}
