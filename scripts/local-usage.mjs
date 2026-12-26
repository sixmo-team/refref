import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  checkJournal, diagnosticLine, directory, installationId, journalFile, workspaceId,
} from "../apps/core/src/local-diagnostics.ts";

const dayMs = 86_400_000;
export function parsePeriod(args) {
  const { values } = parseArgs({ args, options: {
    from: { type: "string", multiple: true }, to: { type: "string", multiple: true },
    workspace: { type: "string", multiple: true },
  } });
  const [from] = values.from ?? [], [to] = values.to ?? [], [workspace] = values.workspace ?? [];
  if (Object.values(values).some(list => list.length !== 1) ||
      ![from, to].every(day => /^\d{4}-\d{2}-\d{2}$/.test(day) &&
        Date.parse(day) >= 0 && new Date(day).toISOString().slice(0, 10) === day) ||
      from >= to || Date.parse(to) - Date.parse(from) > 366 * dayMs ||
      (workspace !== undefined && !workspaceId.test(workspace))) throw new Error("Invalid usage period");
  return { from, to, workspace };
}

// Snapshot only: revocation, expired-session pruning and account changes can alter it.
// PostgreSQL timestamp columns store UTC without an offset. Never return individual rows.
export async function accountSnapshot(sql, { from, to }) {
  return sql`WITH days AS (
      SELECT d AS start, d + interval '1 day' AS finish
      FROM generate_series(${from}::timestamp, ${to}::timestamp - interval '1 day', interval '1 day') d
      WHERE d <= (now() AT TIME ZONE 'UTC')
    ), people AS (
      SELECT u.id, u.created_at FROM public."user" u
      LEFT JOIN partner.account_state a ON a.user_id = u.id
      WHERE u.email_verified AND a.banned IS NOT TRUE AND a.service IS NOT TRUE
    ), accounts AS (
      SELECT date_trunc('day', created_at) AS start, count(*)::int AS total FROM people
      WHERE created_at >= ${from}::timestamp AND created_at < ${to}::timestamp GROUP BY 1
    ), sessions AS (
      SELECT s.user_id, s.created_at, s.expires_at FROM public.session s JOIN people p ON s.user_id = p.id
      WHERE s.created_at < ${to}::timestamp AND s.expires_at > ${from}::timestamp
    )
    SELECT to_char(d.start, 'YYYY-MM-DD') AS day,
      coalesce(a.total, 0) AS "accountsCreated",
      count(s.user_id) FILTER (WHERE s.created_at >= d.start)::int AS "currentSessionsCreated",
      count(DISTINCT s.user_id)::int AS "activeUsersWithSession"
    FROM days d LEFT JOIN accounts a ON a.start = d.start
    LEFT JOIN sessions s ON s.created_at < d.finish AND s.expires_at > d.start
    GROUP BY d.start, a.total ORDER BY d.start`;
}

async function optionalFile(config, day, suffix) {
  try { return await journalFile(config, day, suffix, constants.O_RDONLY); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function counts(config, day) {
  const events = await optionalFile(config, day, "jsonl");
  const errors = {};
  const totals = { workspaceChanges: 0 };
  if (!config.workspace) Object.assign(totals, { registrations: 0, sessionsCreated: 0, signOuts: 0 });
  let complete = false;
  if (events) {
    try {
      let bytes = 0;
      for await (const line of events.file.readLines()) {
        let event;
        try {
          event = JSON.parse(line);
          if (new Date(event.at).toISOString() !== event.at || event.at.slice(0, 10) !== day ||
              diagnosticLine(event, event.at) !== line) throw new Error();
        } catch { throw new Error("Invalid diagnostic entry"); }
        bytes += line.length + 1;
        if (config.workspace && event.workspace !== config.workspace) continue;
        switch (event.type) {
          case "user_sign_up": totals.registrations++; break;
          case "session_created": totals.sessionsCreated++; break;
          case "sign_out": totals.signOuts++; break;
          case "workspace_changed": totals.workspaceChanges++; break;
          case "client_error": errors[event.code] = (errors[event.code] ?? 0) + 1; break;
        }
      }
      const marker = await optionalFile(config, day, "complete");
      if (marker) {
        try { complete = bytes === events.size && await marker.file.readFile("utf8") === String(bytes); }
        finally { await marker.file.close(); }
      }
    } finally { await events.file.close(); }
  }
  if (!complete) for (const key of Object.keys(totals)) if (!totals[key]) totals[key] = null;
  return { day, complete, ...totals, clientErrorsByCode: complete || Object.keys(errors).length ? errors : null };
}

export async function* usageRows(config, snapshot) {
  await checkJournal(config);
  const accounts = new Map(snapshot.map(row => [row.day, row]));
  for (let time = Date.parse(config.from); time < Date.parse(config.to); time += dayMs) {
    const day = new Date(time).toISOString().slice(0, 10);
    const row = await counts(config, day);
    if (!config.workspace) {
      const account = accounts.get(day);
      row.accountsCreated = account?.accountsCreated ?? null;
      row.currentSessionsCreated = account?.currentSessionsCreated ?? null;
      row.activeUsersWithSession = account?.activeUsersWithSession ?? null;
    }
    yield row;
  }
}

async function main() {
  const period = parsePeriod(process.argv.slice(2));
  const installation = process.env.REFREF_INSTALLATION_ID;
  if (!installationId.test(installation) || Object.keys(process.env).some(k => /^(?:PG[A-Z]|DATABASE_URL$)/.test(k)))
    throw new Error("Invalid operator profile");
  const secret = await open("/run/secrets/refref_usage", constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let password;
  try {
    const info = await secret.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid() ||
        info.size > 65 || (info.mode & 0o7777) !== 0o400) throw new Error("Unsafe operator credential");
    password = (await secret.readFile("utf8")).replace(/\n$/, "");
    if (!/^[0-9a-f]{64}$/.test(password)) throw new Error("Invalid credential");
  } finally { await secret.close(); }
  const postgres = createRequire(new URL("../apps/core/package.json", import.meta.url))("postgres");
  const sql = postgres({ host: "database", port: 5432, database: "refref", user: "refref_usage", password,
    max: 1, connect_timeout: 5, onnotice() {}, connection: { statement_timeout: 5000 } });
  try {
    const snapshot = await sql.begin("isolation level repeatable read read only", async tx => {
      const [guard] = await tx`SELECT current_database() = 'refref' AND current_user = 'refref_usage'
        AND current_setting('transaction_read_only') = 'on'
        AND (SELECT marker::text FROM refref_guard.installation) = ${installation}
        AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
        AND NOT has_schema_privilege('public', 'CREATE')
        AND NOT has_table_privilege('public.session', 'INSERT,UPDATE,DELETE,TRUNCATE')
        AND NOT has_table_privilege('public."user"', 'INSERT,UPDATE,DELETE,TRUNCATE')
        AND NOT has_table_privilege('partner.account_state', 'INSERT,UPDATE,DELETE,TRUNCATE')
        AND NOT has_column_privilege('public.session', 'token', 'SELECT')
        AND NOT has_column_privilege('public."user"', 'email', 'SELECT') AS valid
        FROM pg_roles WHERE rolname = current_user`;
      if (!guard?.valid) throw new Error("Operator profile mismatch");
      return period.workspace ? [] : accountSnapshot(tx, period);
    });
    for await (const row of usageRows({ ...period, directory, installation }, snapshot))
      process.stdout.write(JSON.stringify(row) + "\n");
  } finally { await sql.end({ timeout: 5 }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(() => {
  console.error("Local usage unavailable. Check UTC range, installation, operator role and journal permissions.");
  process.exitCode = 1;
});
