import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { requireBuildProfile } from "./public-profile.mjs";

// Evaluated before @refref/auth in the two private entry points. Do not load
// a project .env, use ambient provider credentials, or infer a target DB.
if (process.env.NODE_ENV !== "production" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
    Object.keys(process.env).some(k => /^(?:PG[A-Z]|DATABASE_URL$|BETTER_AUTH_SECRET|GOOGLE_|AWS_|RESEND_|REFREF_(?:(?:SMTP|POSTBOX|RESEND)_|MAIL_(?!FILE$)))/.test(k))) {
  throw new Error("Unsafe private runtime environment");
}

export function readSecret(name, pattern) {
  const fd = openSync(`/run/secrets/${name}`, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 || (stat.mode & 0o7777) !== 0o400 ||
        ![0, process.geteuid()].includes(stat.uid)) throw new Error("Unsafe private runtime mount");
    const value = readFileSync(fd, "utf8").replace(/\n$/, "");
    if (!pattern.test(value)) throw new Error("Invalid private runtime secret");
    return value;
  } finally {
    closeSync(fd);
  }
}

const hex = /^[0-9a-f]{64}$/;
const password = readSecret("refref_app", hex);
process.env.BETTER_AUTH_SECRET = readSecret("refref_auth", hex);
if (password === process.env.BETTER_AUTH_SECRET) throw new Error("Shared runtime credential");

export function privateSettings(source) {
  const built = JSON.parse(readFileSync(new URL("../public-profile.json", import.meta.url), "utf8"));
  const { classic } = requireBuildProfile(source, built);
  if (Object.keys(source).some(key => /^REFREF_MAIL_(?!FILE$)/.test(key)))
    throw new Error("Conflicting private mail settings");
  if (source.WEBHOOK_ALLOW_PRIVATE_TARGETS !== "false" || source.TRUST_PROXY !== "true" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(source.REFREF_INSTALLATION_ID ?? ""))
    throw new Error("Private profile mismatch");
  return {
    NODE_ENV: "production", DATABASE_URL: `postgres://refref_app:${password}@database:5432/refref`,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    CORE_URL: source.CORE_URL, APP_URL: source.APP_URL, AUTH_APP_URL: source.AUTH_APP_URL,
    REFERRAL_HOST_URL: source.REFERRAL_HOST_URL, TRUSTED_ORIGINS: source.TRUSTED_ORIGINS,
    PARTNER_ORIGIN: source.PARTNER_ORIGIN, AUTH_COOKIE_SAME_SITE: source.AUTH_COOKIE_SAME_SITE,
    CLASSIC_API_ORIGIN: classic?.api, CLASSIC_REFER_ORIGIN: classic?.refer,
    ENABLE_PASSWORD_AUTH: source.ENABLE_PASSWORD_AUTH, DISABLE_SIGN_UP: source.DISABLE_SIGN_UP,
    ENABLE_MAGIC_LINK_AUTH: source.ENABLE_MAGIC_LINK_AUTH,
    REFREF_TEAM_MEMBER_LIMIT: source.REFREF_TEAM_MEMBER_LIMIT,
    REFREF_PENDING_INVITE_LIMIT: source.REFREF_PENDING_INVITE_LIMIT,
    REFERRAL_WORKER_ENABLED: source.REFERRAL_WORKER_ENABLED,
    WEBHOOK_ALLOWED_ORIGINS: source.WEBHOOK_ALLOWED_ORIGINS,
    WEBHOOK_ALLOW_PRIVATE_TARGETS: "false", TRUST_PROXY: "true", LOG_LEVEL: source.LOG_LEVEL,
  };
}

// A pooled reserve can reconnect without the advisory lock. No normal
// recycling on this one session: a lost lock fences the entire process,
// including running jobs, instead of permitting a second active worker.
export async function lockInstallation(databaseUrl, installation, purpose) {
  const { default: postgres } = await import("postgres");
  let closing = false;
  const sql = postgres(databaseUrl, {
    max: 1, max_lifetime: null, connect_timeout: 5, onnotice() {},
    connection: { application_name: purpose },
    onclose() {
      if (closing) return;
      console.error("Private installation lock session lost");
      process.exit(1);
    },
  });
  async function release() {
    closing = true;
    await sql.end({ timeout: 5 });
  }
  try {
    const [target] = await sql`SELECT current_database() = 'refref' AND current_user = 'refref_app'
      AND current_setting('server_version_num')::integer / 10000 = 16
      AND current_setting('fsync') = 'on' AND current_setting('full_page_writes') = 'on'
      AND (SELECT marker::text FROM refref_guard.installation) = ${installation}
      AND NOT has_schema_privilege('public', 'CREATE') AS valid`;
    if (!target?.valid) throw new Error("Invalid private database");
    const [lock] = await sql`SELECT pg_try_advisory_lock(hashtextextended(${purpose}, 0)) AS held`;
    if (!lock?.held) throw new Error("Private installation already in use");
    return { sql, release };
  } catch (error) {
    await release();
    throw error;
  }
}
