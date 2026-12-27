import { isDeepStrictEqual } from 'node:util';

// Local drill only. No CLI, admission, signing or deployment authority. A
// snapshot cannot attest to fencing, bank finality, WAL, RTO/RPO or consent.
function requireFact(ok) {
  if (!ok) throw new Error('Cutover drill refused');
}

// One frozen checkout scope and a bounded inbox window, not a balance diff.
// A repeated notification is harmless; a second charge or posting is not.
export function missingPurchases(accepted, callbacks, purchases) {
  requireFact([accepted, callbacks, purchases].every(Array.isArray));
  const orders = new Map(), charges = new Set(), pending = new Set();
  for (const order of accepted) {
    const { projectId, programId, orderId, currency, amountMinor } = order;
    requireFact([projectId, programId, orderId].every(id => typeof id === 'string' && id.trim()) &&
      typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) &&
      typeof amountMinor === 'string' && /^[1-9]\d*$/.test(amountMinor) && !orders.has(orderId));
    orders.set(orderId, order);
  }
  function match(row) {
    const order = orders.get(row.orderId);
    requireFact(order && order.projectId === row.projectId && order.programId === row.programId &&
      order.currency === row.currency && order.amountMinor === row.amountMinor);
  }
  const seen = new Map();
  for (const row of callbacks) {
    match(row);
    const { orderId, chargeId, status } = row;
    if (seen.has(orderId)) {
      requireFact(isDeepStrictEqual(seen.get(orderId), row));
      continue;
    }
    seen.set(orderId, row);
    if (status === 'cancelled') requireFact(chargeId === null);
    else {
      requireFact(status === 'paid' && typeof chargeId === 'string' && chargeId.trim() && !charges.has(chargeId));
      charges.add(chargeId);
      pending.add(orderId);
    }
  }
  requireFact(seen.size === orders.size);
  for (const row of purchases) {
    match(row);
    requireFact(pending.delete(row.orderId));
  }
  return [...pending];
}

// tableChecksums() covers every product table in the disposable target.
// Conservatively treat *any* changed data as forward-only. Even an unchanged
// database cannot erase an independent payment or other external effect.
export function recoveryPath(stop) {
  const { writers, workers, inFlight, frozen, current, externalEffects, accepted, callbacks, purchases } = stop;
  requireFact([writers, workers].every(group => Array.isArray(group) && group.length === 0) && inFlight === 0 &&
    Number.isSafeInteger(externalEffects) && externalEffects >= 0);
  for (const sums of [frozen, current]) requireFact(sums && Object.hasOwn(sums, 'partner.purchase') &&
    Object.values(sums).every(sum => typeof sum === 'string' && /^\d+:[a-f0-9]{32}$/.test(sum)));
  missingPurchases(accepted, callbacks, purchases);
  return externalEffects || callbacks.some(row => row.status === 'paid') || !isDeepStrictEqual(frozen, current)
    ? 'forward' : 'F';
}

// Compare an independently frozen consumer list with metadata from actual
// credential probes. Never include a bearer, password or JWT in either list.
export function checkClientHandover(expected, probes) {
  requireFact(Array.isArray(expected) && Array.isArray(probes) && expected.length === probes.length);
  const clients = new Map(), used = new Set();
  const id = row => JSON.stringify([row.sourceId, row.clientId]);
  for (const row of expected) {
    requireFact([row.sourceId, row.clientId, row.workspaceId].every(value => typeof value === 'string' && value.trim()) &&
      ['live', 'sandbox'].includes(row.environment) && !clients.has(id(row)));
    clients.set(id(row), row);
    used.add(row.sourceId);
    used.add(row.clientId);
  }
  for (const probe of probes) {
    const row = clients.get(id(probe));
    requireFact(row && probe.oldValid === false && row.workspaceId === probe.workspaceId &&
      row.environment === probe.environment && isDeepStrictEqual(row.access, probe.access));
    clients.delete(id(probe));
    if (row.access === null) {
      requireFact(probe.keyId === null && probe.expiresAt === null && probe.newValid === false);
      continue;
    }
    requireFact(probe.newValid === true && row.access && typeof row.access === 'object' && Object.keys(row.access).length &&
      typeof probe.keyId === 'string' && probe.keyId.trim() && !used.has(probe.keyId));
    used.add(probe.keyId);
    requireFact(row.expiresAt === null ? probe.expiresAt === null :
      Number.isSafeInteger(row.expiresAt) && Number.isSafeInteger(probe.expiresAt) &&
      Number.isSafeInteger(probe.checkedAt) && probe.checkedAt > 0 &&
      probe.expiresAt > probe.checkedAt && probe.expiresAt <= row.expiresAt);
  }
}

export function checkRecovery(stop, observed) {
  const path = recoveryPath(stop);
  const { writers, workers, routes, ready, processing, staleAccess, accepted, callbacks, purchases } = observed;
  requireFact([writers, workers, routes].every(group => Array.isArray(group) && group.length === 1 && group[0] === path) &&
    ready === true && processing === 0 && staleAccess === 0 &&
    isDeepStrictEqual(accepted, stop.accepted) && isDeepStrictEqual(callbacks, stop.callbacks) &&
    !missingPurchases(accepted, callbacks, purchases).length);
  checkClientHandover(stop.clients, observed.handover);
}
