import type { SourceRecord } from './preflight.js';
import type { VerifiedMapping } from './identities.js';
import type { HistoryMapping } from './history.js';

export function ensure(verified: unknown): asserts verified {
  if (!verified) throw new Error('Transfer rehearsal refused');
}

// An ACK belongs to one purchase in both signed documents. A count match
// alone could let the loader store the wrong evidence for a historical retry.
export function matchAcknowledgements(history: ReadonlyMap<string, { evidence: string }>,
  finance: ReadonlyMap<string, Record<string, unknown>>) {
  ensure(history.size === finance.size);
  for (const [id, row] of history) ensure(finance.get(id)?.evidence === row.evidence);
}

// F program_user has no product column. Check the actual program map, not
// just the project asserted in the independent membership/key supplement.
export function matchProgramScopes(ids: VerifiedMapping, programs: HistoryMapping['programs']) {
  for (const grant of ids.programUsers.values()) ensure(programs.get(grant.programId)?.projectId === grant.productId);
  for (const key of ids.keys.values()) {
    if (key.action === 'retire' || key.productId === null) continue;
    ensure(key.programId && programs.get(key.programId)?.projectId === key.productId &&
      ids.projects.get(key.productId)?.orgId === key.orgId);
  }
}

// A nonempty target is never a write destination. The only legal retry is
// full independent verification of the committed, matching snapshot.
export function transferMode(mode: 'import' | 'verify', blockers: readonly string[], existing: string | null, snapshot: string) {
  ensure(/^[a-f0-9]{64}$/.test(snapshot));
  if (existing === null) {
    ensure(mode === 'import' && !blockers.length);
    return 'write';
  }
  ensure(existing === snapshot && blockers.every(b => b === 'TARGET_NOT_EMPTY'));
  return 'compare';
}

// Only the signed, per-participant mapping can address ambiguous F external
// IDs. The row importer must still independently match every source PK.
export function mappedBlockers(blockers: readonly string[], count: string | undefined, mapped: number) {
  ensure(count === String(mapped));
  return blockers.filter(blocker => blocker !== 'OWNER_MAPPING_REQUIRED');
}

export function validatePlan(counts: Record<string, string>, stages: readonly (readonly string[])[]) {
  const expected = new Set(Object.keys(counts));
  for (const tables of stages) for (const name of tables) ensure(expected.delete(name));
  ensure(!expected.size);
}

export function claimPage(rows: readonly Pick<SourceRecord, 'table' | 'id'>[]) {
  const table = rows[0]?.table;
  const remaining = new Set(rows.map(row => row.id));
  ensure(table && rows.length === remaining.size && rows.every(r => r.table === table));
  return {
    take(source: string, id: string) { ensure(source === table && remaining.delete(id)); },
    complete() { ensure(!remaining.size); return rows.length; },
  };
}
