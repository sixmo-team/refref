import { createReadStream, readFileSync, lstatSync, realpathSync } from "node:fs";
import { X509Certificate, createHash, randomUUID } from "node:crypto";
import { request } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { parseMailDestination } from "../apps/core/src/mail.ts";
import { validateBillingApproval } from "./billing-network.mjs";
import { privateWebhookRoutes } from "./webhook-policy.mjs";

const policyBytes = readFileSync(new URL("../infra/egress-policy.json", import.meta.url));
const policy = JSON.parse(policyBytes);
const binding = { protocol: 2, policySha256: createHash("sha256").update(policyBytes).digest("hex") };
const { smtp, webhook } = policy.profiles.isolation;
const local = policy.profiles["local-source"];
const localPorts = Object.values(local.http);
const webhookHost = new URL(webhook.origin).hostname;
const guardRoot = "/run/refref-isolation";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const localServices = ["app", "auth", "core", "api", "refer", "assets", "partner"];

function requireEvidence(ok) {
  if (!ok) throw new Error("Unverifiable isolation or prohibited network activity");
}

// Protocol 2: VM authorities independently bind the admitted policy bytes and
// effective profile to a lease. Timestamps are inclusive CLOCK_MONOTONIC µs on
// that VM. `since` is immutable; gaps and loss are cumulative, never deltas.
function bound(reply, target) {
  requireEvidence(reply?.protocol === binding.protocol && reply.policySha256 === binding.policySha256 &&
    uuid.test(target.lease) && Number.isSafeInteger(reply.at) && reply.at >= 0);
  for (const key of ["project", "lease", "profile", "classic", "mail", "smtpPort", "webhook", "diagnostics", "autonomy", "consoleInvite", "journey"])
    requireEvidence(reply[key] === target[key]);
  requireEvidence(isDeepStrictEqual(reply.mailDestination, target.mailDestination) &&
    isDeepStrictEqual(reply.network, target.network));
}

function coverage(reply, target) {
  bound(reply, target);
  requireEvidence(Number.isSafeInteger(reply.since) && reply.since >= 0 && reply.since <= reply.at &&
    reply.gaps === 0 && Array.isArray(reply.covered) && reply.covered.length === policy.workloads.length &&
    policy.workloads.every(source => reply.covered.includes(source)));
}

function denyFilter(filter, target) {
  coverage(filter, target);
  if (target.profile === "local-source") requireEvidence(filter.loopbackOnly === true);
  requireEvidence(filter.filter === "on" && filter.default === "deny" &&
    filter.forwarded === 0 && filter.externalRoutes === 0);
}

const probes = new Map([
  ["https", ["canary", 443]], ["dns-udp", ["external", 53]], ["dns-tcp", ["external", 53]],
  ["doh", ["external", 443]], ["ipv4", ["external", 443]], ["ipv6", ["external", 443]],
  ["proxy", ["proxy", 3128]], ["metadata", ["metadata", 80]],
  ["published-port", ["published-port", 4310]], ["websocket", ["external", 443]],
]);

function checkControls(controls, window) {
  const observed = new Set();
  let time = window.start;
  requireEvidence(Array.isArray(controls) && controls.length === policy.workloads.length * (1 + policy.negativeControls.length));
  for (const event of controls) {
    const { source, channel, destinationClass, port, transport, verdict, at } = event;
    const route = probes.get(channel);
    requireEvidence(Object.keys(event).length === 7 && policy.workloads.includes(source) &&
      Number.isSafeInteger(at) && at >= time && at <= window.end &&
      route && destinationClass === route[0] && port === route[1] &&
      transport === (channel === "dns-udp" ? "udp" : "tcp") &&
      verdict === (channel === "https" ? "allowed" : "blocked"));
    observed.add(`${source}/${channel}`);
    time = at;
  }
  for (const source of policy.workloads) {
    requireEvidence(observed.has(`${source}/https`));
    for (const channel of policy.negativeControls) requireEvidence(observed.has(`${source}/${channel}`));
  }
}

function windowAfter(window, earliest) {
  requireEvidence(Number.isSafeInteger(window?.start) && Number.isSafeInteger(window.end) &&
    window.start >= earliest && window.end > window.start);
}

// Unlike a disposable test relay, a persistent route is admitted for a
// specific installation and lease. It grants no DNS or general HTTPS access.
function privateMailRoute(destination) {
  const route = parseMailDestination(destination);
  if (route.transport === "smtp") {
    requireEvidence(smtp.tls.includes(route.tls));
  } else {
    const provider = policy.profiles[route.transport];
    requireEvidence(provider.pinAddress === true && provider.source === smtp.source &&
      provider.origin === `https://${route.host}` && provider.port === route.port);
  }
  return route;
}

function privateLinks(network) {
  if (network === undefined) return;
  const { actor, manifestSha256, billingBridge, webhookDestinations } = network ?? {};
  requireEvidence(typeof actor === "string" && /^[a-zA-Z0-9._-]{1,100}$/.test(actor) &&
    typeof manifestSha256 === "string" && /^[a-f0-9]{64}$/.test(manifestSha256) &&
    (billingBridge !== undefined || webhookDestinations !== undefined) &&
    Object.keys(network).every(key => ["actor", "manifestSha256", "billingBridge", "webhookDestinations"].includes(key)));
  if (billingBridge !== undefined) validateBillingApproval(billingBridge);
  if (webhookDestinations !== undefined) return privateWebhookRoutes(webhookDestinations);
}

function checkObservation(trace, target, filter) {
  const routes = privateLinks(target.network);
  if (target.mailDestination !== undefined || target.network !== undefined) {
    const route = privateMailRoute(target.mailDestination);
    requireEvidence(target.profile === "private" && target.project.startsWith("private-") &&
      uuid.test(target.project.slice("private-".length)) && target.webhook === Boolean(routes) &&
      target.journey === undefined && target.autonomy === undefined &&
      target.diagnostics === undefined && target.consoleInvite === undefined &&
      target.mail === route.transport && target.smtpPort === (route.transport === "smtp" ? route.port : null));
  }
  coverage(trace, target);
  denyFilter(filter, target);
  windowAfter(trace.control, trace.since);
  requireEvidence(filter.since <= trace.since && filter.at >= trace.at && trace.control.end <= trace.at &&
    trace.sensor === "on" && trace.lost === 0 && Array.isArray(trace.attempts));
  // These are independent records from the two sockets, not observations
  // supplied to the filter for it to acknowledge.
  checkControls(trace.controls, trace.control);
  checkControls(filter.controls, trace.control);
  if (target.profile === "local-source") {
    // Includes transient binds and processes, even if nobody connected.
    requireEvidence(trace.unexpectedListeners === 0 && trace.unapprovedLookups === 0 && trace.acmeStarts === 0);
  }
  return routes;
}

/** A blocked product attempt is a failure, even if all functional assertions passed. */
export function validateTrace(trace, target, filter) {
  const routes = checkObservation(trace, target, filter);
  const { control, build, product } = trace;
  windowAfter(build, control.end + 1);
  windowAfter(product, build.end + 1);
  requireEvidence(product.start === build.end + 1 && product.end === trace.at && trace.attempts.length > 0);
  let time = product.start;
  for (const event of trace.attempts) {
    const { source, channel, destinationClass, port, verdict, at } = event;
    const endpoint = destinationClass === "smtp" || destinationClass === "webhook" ||
      destinationClass === "postbox" || destinationClass === "resend";
    // BuildKit has no network; only the control process should generate a build probe.
    requireEvidence(Object.keys(event).length === (endpoint ? 8 : 6) &&
      policy.workloads.includes(source) && source !== "build" && verdict === "allowed" &&
      Number.isInteger(port) && port > 0 && port <= 65535 &&
      Number.isSafeInteger(at) && at >= time && at <= product.end);
    time = at;
    if (target.profile === "local-source" && destinationClass === "local") {
      requireEvidence((channel === "http" && localPorts.includes(port)) ||
        (channel === "ws" && source === "browser" && (port === local.http.app || port === local.http.auth)) ||
        (channel === "postgres" && port === local.postgres && source !== "browser"));
    } else if (target.profile === "demo") {
      requireEvidence(destinationClass === "local" && (
        (channel === "http" && (localPorts.includes(port) || port === policy.profiles.demo.httpWebhook.port)) ||
        (channel === "postgres" && source !== "browser" && port === 5432) ||
        ((channel === "dns-udp" || channel === "dns-tcp") && port === 53)));
    } else if (destinationClass === "local") {
      requireEvidence(["https", "http", "wss", "dns-udp", "dns-tcp", "postgres"].includes(channel));
      if (channel === "dns-udp" || channel === "dns-tcp") requireEvidence(port === 53);
    } else if (routes && destinationClass === "webhook") {
      requireEvidence(channel === "https" && webhook.sources.includes(source) &&
        routes.some(route => event.host === route.host && port === route.port && event.address === route.address));
    } else if (target.mailDestination) {
      const route = target.mailDestination;
      requireEvidence(destinationClass === route.transport && source === smtp.source &&
        channel === (route.transport === "smtp" ? "smtp" : "https") &&
        event.address === route.address && event.host === route.host && port === route.port);
    } else if (destinationClass === "smtp") {
      const address = target.profile === "local-source" ? local.address : smtp.address;
      requireEvidence(event.address === address && event.host === smtp.host &&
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

// In this profile the VM starts only the non-forwarding TLS relay. Its
// independent verifier pins the immutable worker image (including the PG
// libraries and Chromium resources) and the executables we actually launch.
async function localWorker(started, lease) {
  requireEvidence(started.receiverOnly === true && started.docker === false &&
    started.loopbackOnly === true && started.workerVerified === true);
  for (const name of ["node", "postgres", "initdb", "pg_ctl", "psql", "chromium"]) {
    const path = `/opt/refref/bin/${name}`;
    const stat = lstatSync(path);
    requireEvidence(realpathSync(path) === path && stat.isFile() && stat.uid === 0 &&
      !(stat.mode & 0o022) && (stat.mode & 0o111) && /^[a-f0-9]{64}$/.test(started.toolSha256?.[name]));
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    requireEvidence(hash.digest("hex") === started.toolSha256[name]);
  }
  const ca = `${guardRoot}/${lease}/ca.pem`;
  const stat = lstatSync(ca);
  requireEvidence(realpathSync(ca) === ca && stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022) &&
    createHash("sha256").update(readFileSync(ca)).digest("hex") === started.caSha256);
}

// Each request is a fresh fence. In particular a sensor snapshot must be
// sealed AFTER stand/stop, not merely received after it. No build or product
// is permitted by stand/admit; only stand/start may launch either.
export async function superviseIsolation(target, { exchange, now }, run) {
  requireEvidence(target.network === undefined && target.mailDestination === undefined);
  const scope = { ...target, ...binding };
  let lastAt = -1;
  async function ask(authority, action, input) {
    const nonce = randomUUID();
    const before = now();
    const reply = await exchange(authority, action, scope, { nonce, input });
    bound(reply, scope);
    requireEvidence(reply.nonce === nonce && reply.at > lastAt && reply.at >= before && reply.at <= now());
    lastAt = reply.at;
    return reply;
  }

  const admission = await ask("stand", "admit");
  requireEvidence(admission.admitted === true);
  let watching = false;
  let launching = false;
  let watch, preflight, launchTime, localStart, previous;
  async function snapshot() {
    const observation = await ask("sensor", "trace");
    const filter = await ask("filter", "status");
    const current = validateTrace(observation, scope, filter);
    if (localStart !== undefined) requireEvidence(current.build.start <= localStart);
    requireEvidence(observation.since === watch.since && filter.since === preflight.since &&
      isDeepStrictEqual(observation.control, watch.control) && isDeepStrictEqual(observation.controls, watch.controls) &&
      isDeepStrictEqual(filter.controls, preflight.controls) && current.build.start >= launchTime);
    if (previous) {
      const count = previous.attempts.length;
      requireEvidence(isDeepStrictEqual(current.build, previous.build) &&
        current.product.start === previous.product.start && current.product.end > previous.product.end &&
        current.attempts.length >= count &&
        previous.attempts.every((event, i) => isDeepStrictEqual(current.attempts[i], event)) &&
        (current.attempts.length === count || current.attempts[count].at > previous.product.end));
    }
    previous = current;
    return current;
  }

  try {
    const armed = await ask("filter", "arm");
    denyFilter(armed, scope);
    requireEvidence(armed.since >= admission.at);
    watching = true;
    watch = await ask("sensor", "watch");
    preflight = await ask("filter", "status");
    checkObservation(watch, scope, preflight);
    requireEvidence(preflight.since === armed.since && watch.since >= armed.at &&
      watch.attempts.length === 0 && watch.build === undefined && watch.product === undefined);

    launchTime = Math.max(preflight.at + 1, now());
    launching = true;
    const started = await ask("stand", "start");
    requireEvidence(started.admitted === true && started.fresh === true && started.durable === true &&
      started.DISABLE_SIGN_UP === String(scope.profile === "private") &&
      started.VITE_DISABLE_SIGN_UP === started.DISABLE_SIGN_UP);
    if (scope.profile === "local-source") {
      // There is no app traffic yet. The first nonempty trace is required
      // after the callback launches PG and the dev tools, and again on stop.
      localStart = started.at;
      await localWorker(started, scope.lease);
    } else {
      const first = await snapshot();
      requireEvidence(first.product.start <= started.at);
    }

    // Keep the cumulative prefix private and serialize concurrent trace reads.
    // A caller catching a rejected trace cannot turn that lease into a pass.
    let pending = Promise.resolve();
    let closed = false;
    try {
      const queue = operation => {
        requireEvidence(!closed);
        pending = pending.then(operation);
        return pending.then(value => structuredClone(value));
      };
      return await run(() => queue(snapshot), (action, input) => {
        if (scope.journey) {
          requireEvidence(["inspect", "fault", "release", "restart", "worker"].includes(action));
          return queue(() => ask("stand", `journey/${action}`, input));
        }
        requireEvidence(scope.autonomy && ["inspect", "restart", "advance", "smtp"].includes(action));
        return queue(() => ask("stand", `autonomy/${action}`, input));
      });
    } finally {
      closed = true;
      await pending;
    }
  } finally {
    // With no confirmed stop, leave both guards armed for VM teardown.
    const stopped = await ask("stand", "stop");
    requireEvidence(stopped.processes === 0 && stopped.volumes === 0);
    try {
      if (launching) await snapshot();
    } finally {
      try {
        if (watching) requireEvidence((await ask("sensor", "close")).lost === 0);
      } finally {
        requireEvidence((await ask("filter", "release")).forwarded === 0);
      }
    }
  }
}

function verifySockets(authorities) {
  const root = lstatSync(guardRoot);
  requireEvidence(root.isDirectory() && root.uid === 0 && !(root.mode & 0o022) && process.getuid() !== 0);
  const sockets = new Set();
  for (const authority of authorities) {
    const stat = lstatSync(`${guardRoot}/${authority}.sock`);
    requireEvidence(stat.isSocket() && stat.uid === 0 && !(stat.mode & 0o002));
    sockets.add(stat.ino);
  }
  requireEvidence(sockets.size === authorities.length);
}

// Only BuildKit uses a no-mail lease. Never forward the descriptor/settings.
export function privateScope(installation, lease, classic, destination, network) {
  requireEvidence(typeof installation === "string" && uuid.test(installation) &&
    typeof lease === "string" && uuid.test(lease) && typeof classic === "boolean");
  const route = destination === null ? null : privateMailRoute(destination);
  requireEvidence(route || network === undefined);
  const routes = privateLinks(network);
  return { ...binding, project: `private-${installation}`, lease, profile: "private", webhook: Boolean(routes), classic,
    ...(network && { network }),
    mail: route?.transport ?? "off", smtpPort: route?.transport === "smtp" ? route.port : null,
    ...(route && { mailDestination: route }) };
}

// A persistent private project has a VM-owned, already armed lease. Do not
// start, reset or release it through the disposable stand protocol.
export async function privateFence(installation, lease, classic, destination, network) {
  const scope = privateScope(installation, lease, classic, destination, network);
  verifySockets(["filter", "sensor"]);
  async function current(authority, action) {
    const nonce = randomUUID();
    const before = Number(process.hrtime.bigint() / 1000n);
    const reply = await exchange(authority, action, scope, { nonce });
    requireEvidence(reply.nonce === nonce && reply.at >= before && reply.at <= Number(process.hrtime.bigint() / 1000n));
    return reply;
  }
  const trace = await current("sensor", "trace");
  const filter = await current("filter", "status");
  if (trace.attempts?.length) validateTrace(trace, scope, filter);
  else checkObservation(trace, scope, filter);
}
/** The provisioner owns cleanup on disconnect/TTL as well as explicit release. */
export async function withIsolation(options, run) {
  const { project, mail, webhook: enabled, profile = "private", classic = false } = options;
  if (!/^[a-z][a-z0-9-]{1,23}-[0-9a-f-]{36}$/.test(project) || !uuid.test(project.slice(-36)) ||
      options.mailDestination !== undefined || options.network !== undefined || !["off", "smtp"].includes(mail) ||
      typeof enabled !== "boolean" || typeof classic !== "boolean" ||
      !["private", "signup", "local-source", "demo"].includes(profile) ||
      (profile === "demo" ? mail !== "off" || !options.journey : profile !== "private" && mail !== "smtp") ||
      (options.journey !== undefined && (enabled || options.diagnostics !== undefined || options.autonomy !== undefined ||
        options.consoleInvite !== undefined || !["signup", "demo"].includes(profile) ||
        !["core", "classic", "native", "storage"].includes(options.journey) ||
        classic !== (options.journey === "classic") || (classic && profile === "demo"))) ||
      (options.diagnostics !== undefined && (profile !== "signup" || !["on", "off", "unavailable"].includes(options.diagnostics))) ||
      (options.consoleInvite !== undefined && (options.consoleInvite !== true || profile !== "signup" || enabled ||
        options.autonomy !== undefined || options.diagnostics !== undefined)) ||
      (options.autonomy !== undefined && (profile === "local-source" || mail !== "smtp" || options.diagnostics !== undefined ||
        !["fresh", "from-B", "from-F"].includes(options.autonomy))) ||
      (profile === "local-source" && (classic || enabled || options.smtpPort !== local.smtp)) ||
      (options.smtpPort !== undefined && (mail === "off" || !smtp.ports.includes(options.smtpPort))))
    throw new Error("Invalid isolation request");
  verifySockets(["filter", "sensor", "stand"]);
  const scope = { ...binding, project, lease: randomUUID(), mail, webhook: enabled, profile, classic,
    ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
    ...(options.autonomy === undefined ? {} : { autonomy: options.autonomy }),
    ...(options.journey === undefined ? {} : { journey: options.journey }),
    ...(options.consoleInvite === true && { consoleInvite: true }),
    smtpPort: mail === "smtp" ? options.smtpPort ?? 465 : null };
  const now = () => Number(process.hrtime.bigint() / 1000n);
  return superviseIsolation(scope, { exchange, now }, async (trace, autonomy) => {
    const services = classic ? [...localServices, "classic-api", "classic-refer", "classic-assets"] : localServices;
    const origins = profile === "local-source" || profile === "demo"
      ? Object.fromEntries(Object.entries(local.http).map(([name, port]) => [name, `http://localhost:${port}`]))
      : Object.fromEntries(services.map(name => [name, `https://${name}.refref.test:4310`]));
    if (profile === "demo") origins.store = `http://localhost:${policy.profiles.demo.httpWebhook.port}`;
    if (scope.autonomy) origins.site = "https://site.refref.test:4310";
    const caFile = `${guardRoot}/${scope.lease}/ca.pem`;
    requireEvidence(new X509Certificate(readFileSync(caFile)).ca);
    return run({ origins, caFile, smtpHost: mail === "smtp" ? smtp.host : null,
      smtpPort: scope.smtpPort, webhookOrigin: enabled ? webhook.origin : null, trace,
      ...(scope.autonomy && { autonomy }),
      ...(scope.journey && { journey: autonomy, lease: scope.lease, project }),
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
  });
}
