import { lockInstallation, privateSettings } from "./private-env.mjs";
import "@refref/utils/runtime-env";
import { fileURLToPath } from "node:url";
import { createDb } from "@refref/coredb";
import { webhookTransportFromEnv } from "@refref/referral";
import { buildApp as core } from "../dist/app.js";
import { parseEnv as coreEnv } from "../dist/env.js";
import { startReferralWorker } from "../dist/referral-worker.js";
import { buildApp as api } from "../../api/dist/app.js";
import { parseEnv as apiEnv } from "../../api/dist/env.js";
import { buildApp as refer } from "../../refer/dist/app.js";
import { parseEnv as referEnv } from "../../refer/dist/env.js";
import { listenPrivate } from "./listeners.mjs";

export async function startPrivate(source, signal) {
  signal?.throwIfAborted();
  const common = privateSettings(source);
  const env = coreEnv({ ...common, REFREF_MAIL_FILE: source.REFREF_MAIL_FILE,
    REFREF_INSTALLATION_ID: source.REFREF_INSTALLATION_ID, REFREF_LOCAL_DIAGNOSTICS: source.REFREF_LOCAL_DIAGNOSTICS,
    CONSOLE_INVITE_PROJECT_ID: source.CONSOLE_INVITE_PROJECT_ID, CONSOLE_INVITE_PROGRAM_ID: source.CONSOLE_INVITE_PROGRAM_ID });
  const webhookTransport = webhookTransportFromEnv(env.WEBHOOK_ALLOWED_ORIGINS, false);
  const apiSettings = apiEnv(common);
  const referSettings = referEnv(common);
  const db = createDb(common.DATABASE_URL);
  let lock;
  const closePool = async () => {
    try { await db.$client.end({ timeout: 5 }); }
    finally { await lock?.release(); }
  };
  const listeners = [];
  try {
    lock = await lockInstallation(common.DATABASE_URL, source.REFREF_INSTALLATION_ID, "refref:private-server");
    signal?.throwIfAborted();
    const main = await core({ env: { ...env, REFERRAL_WORKER_ENABLED: false }, db, webhookTransport });
    listeners.push({ app: main, host: env.HOST, port: env.PORT });
    signal?.throwIfAborted();
    const product = await api({ env: apiSettings, db, webhookTransport });
    listeners.push({ app: product, host: apiSettings.HOST, port: apiSettings.PORT });
    signal?.throwIfAborted();
    const redirect = await refer({ env: referSettings, db });
    listeners.push({ app: redirect, host: referSettings.HOST, port: referSettings.PORT });
  } catch (error) {
    await Promise.allSettled(listeners.map(({ app }) => app.close()));
    await closePool();
    throw error;
  }
  return listenPrivate(listeners, env.REFERRAL_WORKER_ENABLED
    ? () => startReferralWorker(db, listeners[0].app.log, webhookTransport)
    : undefined, closePool, signal);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const startup = startPrivate(process.env, controller.signal);
  const fail = () => {
    console.error("Private backend startup or shutdown failed");
    process.exitCode = 1;
  };
  const close = () => {
    controller.abort();
    void startup.then(stop => stop(), () => {}).catch(fail);
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  startup.catch(error => { if (error !== controller.signal.reason) fail(); });
}
