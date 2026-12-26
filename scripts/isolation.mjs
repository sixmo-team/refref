import { readFileSync, lstatSync } from "node:fs";
import { X509Certificate, randomUUID } from "node:crypto";
import { request } from "node:http";

const policy = JSON.parse(readFileSync(new URL("../infra/egress-policy.json", import.meta.url)));
const { smtp, webhook } = policy.profiles.isolation;
const webhookHost = new URL(webhook.origin).hostname;
const guardRoot = "/run/refref-isolation";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const localServices = ["app", "auth", "core", "api", "refer", "assets", "partner"];

function requireEvidence(ok) {
  if (!ok) throw new Error("Unverifiable isolation or prohibited network activity");
}

function safeAttempt(event, timed) {
  const { source, channel, destinationClass, port, verdict, at } = event;
  const endpoint = timed && (destinationClass === "smtp" || destinationClass === "webhook");
  requireEvidence(Object.keys(event).length === (endpoint ? 8 : timed ? 6 : 5) &&
    policy.workloads.includes(source) && typeof channel === "string" && typeof destinationClass === "string" &&
    Number.isInteger(port) && port > 0 && port <= 65535 &&
    ["blocked", "allowed"].includes(verdict) && (!timed || Number.isSafeInteger(at)));
}

/** A blocked product attempt is a failure, even if all functional assertions passed. */
export function validateTrace(trace, target) {
  for (const key of ["project", "lease", "profile", "classic", "mail", "smtpPort", "webhook"]) requireEvidence(trace[key] === target[key]);
  requireEvidence(uuid.test(target.lease) && trace.filter === "on" && trace.sensor === "on" &&
    trace.lost === 0 && trace.forwarded === 0 && Array.isArray(trace.covered) &&
    Array.isArray(trace.controls) && Array.isArray(trace.attempts) && trace.attempts.length > 0);
  const { control, build, product } = trace;
  let deadline = -1;
  for (const window of [control, build, product]) {
    requireEvidence(Number.isSafeInteger(window.start) && Number.isSafeInteger(window.end) &&
      window.start > deadline && window.end > window.start);
    deadline = window.end;
  }
  const observed = new Set();
  for (const event of trace.controls) {
    safeAttempt(event, false);
    requireEvidence(event.destinationClass === "canary" ? event.verdict === "allowed" && event.channel === "https" && event.port === 443
      : event.verdict === "blocked" && event.destinationClass === "external" && policy.negativeControls.includes(event.channel));
    observed.add(`${event.source}/${event.channel}`);
  }
  for (const source of policy.workloads) {
    requireEvidence(trace.covered.includes(source));
    for (const channel of ["https", ...policy.negativeControls]) requireEvidence(observed.has(`${source}/${channel}`));
  }
  for (const event of trace.attempts) {
    safeAttempt(event, true);
    const { source, channel, destinationClass, port, verdict, at } = event;
    // BuildKit has no network; only the control process should generate a build probe.
    requireEvidence(at >= product.start && at <= product.end && source !== "build" && verdict === "allowed");
    if (destinationClass === "local") {
      requireEvidence(["https", "http", "wss", "dns-udp", "dns-tcp", "postgres"].includes(channel));
    } else if (destinationClass === "smtp") {
      requireEvidence(event.address === smtp.address && event.host === smtp.host &&
        target.mail === "smtp" && source === smtp.source && channel === "smtp" &&
        port === target.smtpPort && smtp.ports.includes(port));
    } else {
      requireEvidence(event.address === webhook.address && event.host === webhookHost &&
        target.webhook === true && destinationClass === "webhook" &&
        webhook.sources.includes(source) && channel === "https" && port === webhook.port);
    }
  }
  return { control, build, product, covered: trace.covered, attempts: trace.attempts };
}

// The VM, never the project or a checkout-supplied binary, owns these Unix
// sockets. The filter cannot issue observations on the sensor's behalf.
async function exchange(authority, action, scope, extra) {
  const socketPath = `${guardRoot}/${authority}.sock`;
  const response = await new Promise((resolve, reject) => {
    const req = request({ socketPath, path: `/${action}`, method: "POST", agent: false,
      signal: AbortSignal.timeout(action === "start" ? 600_000 : 60_000),
      headers: { "content-type": "application/json" },
    }, resolve);
    req.once("error", reject);
    req.end(JSON.stringify({ ...scope, ...extra }));
  });
  requireEvidence(response.statusCode === 200);
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    requireEvidence(size <= 16 * 1024 * 1024);
    chunks.push(chunk);
  }
  let result;
  try { result = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new Error("Invalid isolation authority response"); }
  requireEvidence(result.project === scope.project && result.lease === scope.lease);
  return result;
}

/** The provisioner owns cleanup on disconnect/TTL as well as explicit release. */
export async function withIsolation(options, run) {
  const { project, mail, webhook: enabled, profile = "private", classic = false } = options;
  if (!/^[a-z][a-z0-9-]{1,23}-[0-9a-f-]{36}$/.test(project) || !uuid.test(project.slice(-36)) ||
      !["off", "smtp"].includes(mail) || typeof enabled !== "boolean" || typeof classic !== "boolean" ||
      !["private", "signup"].includes(profile) || (profile === "signup" && mail !== "smtp") ||
      (options.smtpPort !== undefined && (mail === "off" || !smtp.ports.includes(options.smtpPort))))
    throw new Error("Invalid isolation request");
  const root = lstatSync(guardRoot);
  requireEvidence(root.isDirectory() && root.uid === 0 && !(root.mode & 0o022) && process.getuid() !== 0);
  const sockets = new Set();
  for (const authority of ["filter", "sensor", "stand"]) {
    const stat = lstatSync(`${guardRoot}/${authority}.sock`);
    requireEvidence(stat.isSocket() && stat.uid === 0 && !(stat.mode & 0o002));
    sockets.add(stat.ino);
  }
  requireEvidence(sockets.size === 3);
  const scope = { project, lease: randomUUID(), mail, webhook: enabled, profile, classic,
    smtpPort: mail === "smtp" ? options.smtpPort ?? 465 : null };
  const trace = async () => {
    const [enforcement, observation] = await Promise.all([
      exchange("filter", "status", scope), exchange("sensor", "trace", scope),
    ]);
    return validateTrace({ ...observation, filter: enforcement.filter, forwarded: enforcement.forwarded }, scope);
  };
  try {
    const armed = await exchange("filter", "arm", scope);
    requireEvidence(armed.filter === "on" && armed.forwarded === 0 && armed.externalRoutes === 0);
    const watching = await exchange("sensor", "watch", scope);
    requireEvidence(watching.sensor === "on" && watching.lost === 0);
    const started = await exchange("stand", "start", scope);
    requireEvidence(started.admitted === true && started.fresh === true && started.durable === true);
    // The signup fixture uses separate admitted SPA/server builds, not a
    // flag override in the closed private image.
    requireEvidence(started.profile === profile && started.DISABLE_SIGN_UP === String(profile === "private") &&
      started.VITE_DISABLE_SIGN_UP === started.DISABLE_SIGN_UP);
    requireEvidence(started.classic === classic);
    const services = classic ? [...localServices, "classic-api", "classic-refer", "classic-assets"] : localServices;
    const origins = Object.fromEntries(services.map(name => [name, `https://${name}.refref.test:4310`]));
    const caFile = `${guardRoot}/${scope.lease}/ca.pem`;
    requireEvidence(new X509Certificate(readFileSync(caFile)).ca);
    await trace();
    return await run({ origins, caFile, smtpHost: mail === "smtp" ? smtp.host : null,
      smtpPort: scope.smtpPort, webhookOrigin: enabled ? webhook.origin : null, trace,
      async readMail(to) {
        requireEvidence(mail === "smtp" && typeof to === "string" && /^[^\s@]+@[^\s@]+\.test$/.test(to));
        const result = await exchange("stand", "mail", scope, { to });
        requireEvidence(result.to === to && typeof result.html === "string" && result.tls === true);
        return { to, html: result.html };
      },
      async readWebhook(id) {
        requireEvidence(enabled && typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
        const result = await exchange("stand", "webhook", scope, { id });
        requireEvidence(result.id === id && result.verified === true);
        return result.payload;
      },
    });
  } finally {
    // A shutdown attempt is product traffic. Never remove the filter until
    // the VM has confirmed there are no processes left in this lease.
    const stopped = await exchange("stand", "stop", scope);
    requireEvidence(stopped.processes === 0 && stopped.volumes === 0);
    try { await trace(); }
    finally {
      const closed = await exchange("sensor", "close", scope);
      requireEvidence(closed.lost === 0);
      const released = await exchange("filter", "release", scope);
      requireEvidence(released.forwarded === 0);
    }
  }
}
