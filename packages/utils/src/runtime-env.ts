import { existsSync } from "node:fs";

// Import this subpath before loading Better Auth, not through the plugin barrel.
// The telemetry package ORs an environment override with its client option.
if (process.env.NODE_ENV !== "production" && existsSync(".env")) {
  process.loadEnvFile();
}
for (const key of Object.keys(process.env)) {
  if (/^(BETTER_AUTH_TELEMETRY(?:_.*)?|(?:https?|all|no)_proxy|NODE_USE_ENV_PROXY|TURBO_(?:TOKEN|TEAM|API|REMOTE_CACHE_.*))$/i.test(key)) {
    delete process.env[key];
  }
}
process.env.BETTER_AUTH_TELEMETRY = "false";
process.env.NEXT_TELEMETRY_DISABLED = "1";
process.env.TURBO_TELEMETRY_DISABLED = "1";
process.env.DO_NOT_TRACK = "1";
