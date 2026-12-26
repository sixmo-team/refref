import { constants } from "node:fs";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

export const directory = "/var/lib/refref-diagnostics";
export const maxBytes = 5 * 1024 * 1024;
export const installationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const workspaceId = /^[A-Za-z0-9_-]{1,128}$/;
export const clientCodes = ["exception", "rejection"] as const;
export type Diagnostic =
  | { type: "user_sign_up" | "session_created" | "sign_out" }
  | { type: "workspace_changed"; workspace: string }
  | { type: "client_error"; code: (typeof clientCodes)[number]; workspace?: string };

/** Only this Core document has the existing host-only session cookie. */
export function diagnosticsFrame(appOrigin: string) {
  return `const app = ${JSON.stringify(appOrigin)};
addEventListener("message", function receive(event) {
  if (event.source !== parent || event.origin !== app || !${JSON.stringify(clientCodes)}.includes(event.data)) return;
  removeEventListener("message", receive);
  const done = () => parent.postMessage("diagnostics:done", app);
  fetch("/apps/v1/local-diagnostics", {
    method: "POST", mode: "same-origin", credentials: "same-origin", redirect: "error",
    referrerPolicy: "same-origin", cache: "no-store", headers: { "content-type": "application/json" },
    body: JSON.stringify({code: event.data})
  }).then(done, done);
});`;
}

export function diagnosticLine(event: Diagnostic, at: string) {
  // Project fields even for internal callers; never stringify the input object.
  const { type } = event;
  const workspace = type === "workspace_changed" || type === "client_error" ? event.workspace : undefined;
  const code = type === "client_error" ? event.code : undefined;
  if ((workspace !== undefined && (typeof workspace !== "string" || !workspaceId.test(workspace))) ||
      (type === "workspace_changed" && !workspace) ||
      (type === "client_error" && (!code || !clientCodes.includes(code))) ||
      !["user_sign_up", "session_created", "sign_out", "workspace_changed", "client_error"].includes(type))
    throw new Error("Invalid diagnostic event");
  return JSON.stringify({ type, at, workspace, code });
}

interface Journal { directory: string; installation: string }
export async function checkJournal(config: Journal) {
  const info = await lstat(config.directory);
  if (!installationId.test(config.installation) || !info.isDirectory() ||
      info.uid !== process.geteuid!() || (info.mode & 0o7777) !== 0o700)
    throw new Error("Unsafe diagnostic directory");
}

export async function journalFile(config: Journal, day: string, suffix: "jsonl" | "complete", flags: number) {
  const path = join(config.directory, `${config.installation}-${day}.${suffix}`);
  const file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid!() ||
        (info.mode & 0o7777) !== 0o600 || info.size > (suffix === "jsonl" ? maxBytes : 16))
      throw new Error("Unsafe diagnostic file");
    return { file, size: info.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);
const dayMs = 86_400_000;

/** The private installation lease permits one writer. Never block a request on disk. */
export function localDiagnostics(config: Journal, unavailable: () => void) {
  let tail = Promise.resolve();
  let pending = 0;
  let timer: NodeJS.Timeout;
  const start = (day: string, full: boolean) => ({ day, full, failed: false, bytes: 0 });
  let current = start(utcDay(Date.now()), false);
  function fail(state: typeof current) {
    if (!state.failed) {
      state.failed = true;
      unavailable();
    }
  }
  function enqueue(state: typeof current, work: () => Promise<void>) {
    pending++;
    tail = tail.then(async () => {
      try { await work(); } catch { fail(state); } finally { pending--; }
    });
  }
  function prepare(state: typeof current) {
    enqueue(state, async () => {
      await checkJournal(config);
      // Retain the current and previous UTC day only, at most 5 MiB apiece.
      const yesterday = utcDay(Date.parse(state.day) - dayMs);
      const names = new RegExp(`^${config.installation}-(\\d{4}-\\d{2}-\\d{2})\\.(jsonl|complete)$`);
      for (const name of await readdir(config.directory)) {
        const match = names.exec(name);
        if (match && (match[1]! < yesterday || (match[1] === state.day && match[2] === "complete")))
          await unlink(join(config.directory, name));
      }
      const { file, size } = await journalFile(config, state.day, "jsonl", constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY);
      await file.close();
      state.bytes = size;
      if (size) state.full = false;
    });
  }
  function rotate(now: number) {
    const day = utcDay(now);
    if (day === current.day) return;
    const previous = current;
    const adjacent = utcDay(Date.parse(previous.day) + dayMs) === day;
    current = start(day, adjacent);
    if (adjacent && previous.full) enqueue(previous, async () => {
      if (previous.failed) return;
      // Only a continuously observed, closed day can prove zero events.
      const { file } = await journalFile(config, previous.day, "complete", constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
      try { await file.writeFile(String(previous.bytes)); } finally { await file.close(); }
    });
    prepare(current);
  }
  function schedule() {
    const now = Date.now();
    rotate(now);
    timer = setTimeout(schedule, dayMs - now % dayMs);
    timer.unref();
  }
  prepare(current);
  schedule();
  return {
    record(event: Diagnostic) {
      const now = Date.now();
      rotate(now);
      const state = current;
      if (state.failed || pending >= 1024) return fail(state);
      enqueue(state, async () => {
        if (state.failed) return;
        const line = diagnosticLine(event, new Date(now).toISOString()) + "\n";
        const { file, size } = await journalFile(config, state.day, "jsonl", constants.O_APPEND | constants.O_WRONLY);
        try {
          if (size !== state.bytes || size + line.length > maxBytes) return fail(state);
          await file.writeFile(line);
          state.bytes += line.length;
        } finally { await file.close(); }
      });
    },
    close() {
      clearTimeout(timer);
      return tail;
    },
  };
}
