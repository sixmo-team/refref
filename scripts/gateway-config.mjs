import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { privateProfile } from "../apps/core/scripts/public-profile.mjs";

function cspHash(html) {
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  if (inline.length !== 1) throw new Error("Review the inline theme before changing CSP");
  return createHash("sha256").update(inline[0][1].replace(/\r\n?/g, "\n")).digest("base64");
}

const staticBudget = "limit_req zone=static_requests burst=120 nodelay;";
const headers = `add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy no-referrer always;
    add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;`;

export function gatewayHosts(profile, html) {
  const { origins, classic } = profile;
  // The optional billing listener authenticates its own alias, but the API
  // accepts only the authority pinned in this immutable public profile.
  const blocks = [`map $host $refref_partner_authority { default ${new URL(origins.partner).host}; }`];
  function serve(origin, routes, legacy = false) {
    const { host, hostname } = new URL(origin);
    const address = legacy ? "8000" : "8443 ssl";
    const requireName = legacy ? "" : `if ($ssl_server_name != ${hostname}) { return 421; }`;
    blocks.push(`server {
    listen 127.0.0.1:${address} proxy_protocol;
    server_name ${hostname};
    ${requireName}
    if ($http_host != ${host}) { return 421; }
    if ($ambiguous_path) { return 400; }
    ${headers}
    location = /healthz { return 200 'ok'; }
    location = /ingest { return 404; }
    location ^~ /ingest/ { return 404; }
    location ^~ /api/configure { return 404; }
    location ^~ /api/reset { return 404; }
    ${routes}
  }`);
  }
  function proxy(upstream, origin, mode, options = "") {
    const host = new URL(origin).host;
    const strip = [];
    if (mode !== "session") strip.push("Cookie");
    if (!["session", "api", "widget"].includes(mode)) strip.push("Authorization");
    if (!["api", "key"].includes(mode)) strip.push("X-Api-Key");
    return `{
      ${options}
      proxy_set_header Host ${host};
      proxy_set_header X-Forwarded-Host ${host};
      proxy_set_header X-Forwarded-For $remote_addr;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Forwarded-Proto $scheme;
      proxy_set_header X-Forwarded-Port "";
      proxy_set_header Forwarded "";
      ${strip.map(name => `proxy_set_header ${name} "";`).join("\n      ")}
      proxy_pass http://${upstream};
    }`;
  }
  function health(service, origin, prefix = "") {
    return ["/", "/health"].map(path => `location = ${prefix}${path} ${proxy(`${service}${path}`, origin, "none", "if ($request_method != GET) { return 405; }")}`).join("\n");
  }
  const reject = "location / { return 404; }";
  if (origins.site) serve(origins.site, `root /srv/site;
    add_header X-Frame-Options DENY always;
    location = / { try_files /index.html =404; }
    location ~ \\.mjs$ { ${staticBudget} types { text/javascript mjs; } try_files $uri =404; }
    location = /api/search { default_type application/json; try_files $uri =404; }
    location / { ${staticBudget} try_files $uri/index.html $uri =404; }`);
  for (const app of ["app", "auth"]) {
    const hash = cspHash(html[app]);
    const connect = app === "app" ? `${origins.core} ${origins.api} ${origins.assets}` : origins.core;
    serve(origins[app], `root /srv/${app};
    add_header X-Frame-Options DENY always;
    add_header Content-Security-Policy "default-src 'none'; script-src 'self' 'sha256-${hash}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:${app === "app" ? ` ${origins.assets}` : ""}; font-src 'self' data:; connect-src 'self' ${connect}; frame-src ${origins.assets}${app === "app" && profile.diagnostics ? ` ${origins.core}/apps/v1/local-diagnostics/frame` : ""}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" always;
    location ~ ^/(?:api|apps|tracking|v1|openapi|r)(?:/|$) { return 404; }
    location ~ ^/(?:_assets|assets)/ { ${staticBudget} try_files $uri =404; }
    location = /index.html { expires -1; }
    ${app === "app" ? `location = /source/ { root /srv; try_files /source/index.html =404; }
    location ~ "^/source/refref-[a-f0-9]{40}\\.tar$" {
      ${staticBudget} root /srv; types { application/x-tar tar; } try_files $uri =404;
    }` : ""}
    location /source/ { return 404; }
    location / { try_files $uri /index.html; }`);
  }
  serve(origins.core, `location = /health ${proxy("core", origins.core, "none")}
    location ~ ^/(?:api/auth|apps/v1)(?:/|$) ${proxy("core", origins.core, "session")}
    ${reject}`);
  serve(origins.api, `${health("api", origins.api)}
    location = /openapi ${proxy("api", origins.api, "none")}
    location /v1/ ${proxy("api", origins.api, "api", "if ($double_auth) { return 400; }")}
    ${reject}`);
  serve(origins.refer, `${health("refer", origins.refer)}
    location / ${proxy("refer", origins.refer, "none")}`);
  serve(origins.assets, `location ^~ /classic/ { return 404; }
    location = /logo.svg { ${staticBudget} root /srv/app; }
    location / ${proxy("assets", origins.assets, "none", staticBudget)}`);
  function assetRoute(name, origin, direct) {
    const alias = `(?:${name}(?:\\.v1|\\.latest|\\.classic\\.v1)?|scripts/${name})\\.js`;
    const pattern = `^${direct ? "" : "/assets"}(/${alias})$`;
    const root = direct && name === "widget" ? "/classic/direct" : "/classic";
    return `location ~ ${pattern} ${proxy("assets", origin, "none",
      `${staticBudget} if ($request_method !~ ^(GET|HEAD|OPTIONS)$) { return 405; } rewrite ${pattern} ${root}$1 break;`)}`;
  }
  const classicAssets = (origin, direct) => ["widget", "attribution"]
    .map(name => assetRoute(name, origin, direct)).join("\n    ");
  const legacyRoutes = `${health("api", origins.partner, "/tracking")}
    location = /r/ ${proxy("refer/health", origins.partner, "none", "if ($request_method != GET) { return 405; }")}
    location /tracking/ ${proxy("api", origins.partner, "api", "if ($double_auth) { return 400; }")}
    location /r/ ${proxy("refer", origins.partner, "none", "if ($request_method != GET) { return 405; } rewrite ^(.*)$ $1? break;")}
    ${classicAssets(origins.partner, false)}
    location ~ ^/participant-portal(?:/|$) { return 308 ${origins.app}$request_uri; }
    ${reject}`;
  serve(origins.partner, legacyRoutes);
  for (const host of ["localhost", "127.0.0.1"]) serve(`http://${host}:4310`, legacyRoutes, true);
  if (classic) {
    const guard = verb => `if ($request_method !~ ^(${verb}|OPTIONS)$) { return 405; } if ($double_auth) { return 400; }`;
    const operations = [
      ["programs/[a-zA-Z0-9_-]+", "GET", "key"], ["widget/init", "POST", "widget"],
      ["track/signup", "POST", "key"], ["track/purchase", "POST", "key"],
    ].map(([route, method, mode]) => {
      const target = `^(/v1/${route})${route.startsWith("track/") ? "/?" : ""}$`;
      return `location ~ ${target} ${proxy("api", classic.api, mode, `${guard(method)} rewrite ${target} /tracking$1 break;`)}`;
    });
    serve(classic.api, `${health("api", classic.api)}
    location = /openapi ${proxy("api/tracking/openapi", classic.api, "none", guard("GET"))}
    ${operations.join("\n    ")}
    ${reject}`);
    serve(classic.refer, `${health("refer", classic.refer)}
    location ~ ^/[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)?$ ${proxy("refer", origins.partner, "none", "if ($request_method != GET) { return 405; } rewrite ^(.*)$ /r$1? break;")}
    ${reject}`);
    serve(classic.assets, `${classicAssets(classic.assets, true)}
    ${reject}`);
  }
  return blocks.join("\n");
}

// Both paths are internal to the networkless builder. Admission has already
// rejected unlisted inputs, symlinks, source files and unexpected extensions.
export function stageSite(profile, admission, output) {
  if (!profile.origins.site) return mkdirSync(output);
  const site = JSON.parse(readFileSync(`${admission}/site/profile.json`, "utf8"));
  if (site.origin !== profile.origins.site || site.sourceAppOrigin !== (profile.sourceOffer ? profile.origins.app : null))
    throw new Error("Site export differs from the public build");
  cpSync(`${admission}/site/out`, output, { recursive: true, force: false, errorOnExist: true });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("VITE_"))
    .map(([key, value]) => [key.slice(5), value]));
  const profile = privateProfile({ ...source, REFERRAL_HOST_URL: source.REFER_URL,
    CLASSIC_API_ORIGIN: process.env.CLASSIC_API_ORIGIN, CLASSIC_REFER_ORIGIN: process.env.CLASSIC_REFER_ORIGIN,
    CLASSIC_ASSETS_ORIGIN: process.env.CLASSIC_ASSETS_ORIGIN });
  if (source.REFREF_API_ENDPOINT !== profile.origins.api) throw new Error("Asset endpoint drift");
  stageSite(profile, "/admission", "/tmp/site");
  const html = { app: readFileSync("apps/webapp/dist/index.html", "utf8"), auth: readFileSync("apps/auth/dist/index.html", "utf8") };
  writeFileSync("/tmp/private-hosts.conf", gatewayHosts(profile, html), { flag: "wx" });
  writeFileSync("/tmp/public-profile.json", JSON.stringify(profile), { flag: "wx" });
}
