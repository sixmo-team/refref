import type { DBType } from '@refref/coredb';
import { sql } from 'drizzle-orm';
import type { Transaction } from '../service.js';
import { catalogDigest, fromAdmittedSource, inspect, rehearsalInputs, type Evidence, type Inventory,
  type SourceRecord } from './preflight.js';
import { ensure, matchAcknowledgements, matchProgramScopes, mappedBlockers, transferMode, validatePlan, claimPage } from './rehearsal-policy.js';
import { sourceClock } from './source-time.js';
import { finalizeIdentityPolicies, identityTables, identityRows, importIdentities, parseVerifiedMapping } from './identities.js';
import { finalizeHistory, historyTables, historyRows, importHistory, parseHistoryMapping } from './history.js';
import { financeRows, financeTables, importFinance, parseFinanceMapping } from './finance.js';
import { assertJournal, sourceHasher, targetDigest, verify } from './verify.js';

type Sql = DBType['$client'];
type RecordEntry = (tx: Transaction, entry: {
  sourceTable: string; sourceId: string; disposition: string; detail: Record<string, unknown>;
}) => Promise<void>;

// A reader may see a valid target and lose a race before the writer connects.
// Recheck the marker, role, schema, empty tables and journals in the write
// window. A competing rehearsal must fail, not wait and start a second load.
async function emptyTarget(tx: Transaction, target: Sql, inventory: Inventory, evidence: Evidence) {
  await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
  await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
  await tx.execute(sql`SET LOCAL row_security = off`);
  // Lock the version fence before the first serializable snapshot. Only
  // the disposable transfer role may activate policy in this protocol.
  await tx.execute(sql`LOCK TABLE public.project IN EXCLUSIVE MODE NOWAIT`);
  await assertJournal(tx);
  const [identity] = await tx.execute<{ authorized: boolean }>(sql`
    SELECT current_database()='refref_target' AND current_user='transfer_writer' AND session_user=current_user
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
      AND NOT pg_has_role(current_user,'refref_app','MEMBER')
      AND pg_try_advisory_xact_lock(735539, 9)
      AND (SELECT marker::text FROM ONLY refref_guard.installation)=${evidence.targetMarker}
      AND NOT EXISTS (SELECT FROM ONLY refref_guard.transfer_receipt)
      AND NOT EXISTS (SELECT FROM ONLY refref_guard.transfer_completion) AS authorized
    FROM pg_catalog.pg_roles WHERE rolname=current_user`);
  ensure(identity?.authorized && inventory.target.schema === await catalogDigest(target));
  for (const key of Object.keys(inventory.target.counts)) {
    const [space, name] = key.split('.');
    ensure((space === 'public' || space === 'partner') && name && inventory.target.counts[key] === '0');
    const rows = await tx.execute(sql`SELECT 1 FROM ${sql.identifier(space)}.${sql.identifier(name)} LIMIT 1`);
    ensure(!rows.length);
  }
}

async function firstClaim(tx: Transaction, snapshot: string, projectId: string, buyerId: string) {
  const [row] = await tx.execute<{ event: string | null }>(sql`
    SELECT detail->>'firstPurchaseEventId' AS event FROM ONLY refref_guard.transfer_receipt
    WHERE snapshot=${snapshot} AND source_table='public.participant' AND source_id=${buyerId}
      AND disposition='imported' AND detail->>'projectId'=${projectId} AND detail ? 'firstPurchaseEventId'`);
  ensure(row);
  return row.event;
}

export async function rehearse(mode: 'import' | 'verify', source: Sql, target: Sql, evidence: Evidence,
  openWriter: () => DBType) {
  const inputs = rehearsalInputs(evidence);
  const { snapshot, manifest } = inputs;
  const inventory = await inspect(source, target, evidence);
  const identities = parseVerifiedMapping(inputs.identities.bytes, inputs.identities.hash);
  const history = parseHistoryMapping(inputs.history.bytes, inputs.history.hash);
  const finance = parseFinanceMapping(inputs.finance.bytes, inputs.finance.hash);
  ensure([history, finance].every(m => m.archiveRef === identities.archiveRef && m.cutoverAt === identities.cutoverAt &&
    m.checkpoint === identities.checkpoint && m.sourceCatalog === identities.sourceCatalog && m.timeBasis === identities.timeBasis));
  matchAcknowledgements(history.acknowledgements, finance.acknowledgements);
  matchProgramScopes(identities, history.programs);
  validatePlan(inventory.source.counts, [identityTables, historyTables, financeTables]);
  const blockers = mappedBlockers(inventory.blockers, inventory.source.counts['public.participant'], identities.participants.size);
  ensure(inventory.stage === 'F' && inventory.timeBasis && blockers.every(b => b === 'TARGET_NOT_EMPTY'));
  const utc = sourceClock(inventory.timeBasis);
  const [completed] = await target.begin('isolation level repeatable read read only', async tx => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await assertJournal(tx);
    return tx<{ snapshot: string; manifest: string }[]>`SELECT snapshot, manifest FROM ONLY refref_guard.transfer_completion`;
  });
  ensure(!completed || completed.manifest === manifest);
  if (transferMode(mode, blockers, completed?.snapshot ?? null, snapshot) === 'write') {
    const accepted = { ...inventory, blockers };
    await fromAdmittedSource(source, evidence, async read => {
      const writer = openWriter();
      try {
        await writer.transaction(async tx => {
          await emptyTarget(tx, target, inventory, evidence);
          const hash = sourceHasher(inventory.source.counts);
          async function stage(tables: readonly string[], load: (rows: SourceRecord[], record: RecordEntry) => Promise<unknown>) {
            for (const table of tables) {
              let count = 0n;
              for await (const rows of read(table)) {
                const page = claimPage(rows);
                for (const row of rows) hash.add(row);
                await load(rows, async (owner, { sourceTable, sourceId, disposition, detail }) => {
                  ensure(owner === tx && disposition !== 'quarantined');
                  page.take(sourceTable, sourceId);
                  await tx.execute(sql`INSERT INTO refref_guard.transfer_receipt
                    (snapshot, source_table, source_id, disposition, detail)
                    VALUES (${snapshot}, ${sourceTable}, ${sourceId}, ${disposition}, ${JSON.stringify(detail)}::jsonb)`);
                });
                count += BigInt(page.complete());
              }
              ensure(count.toString() === inventory.source.counts[table]);
            }
          }
          await stage(identityTables, (rows, record) => importIdentities(tx,
            { inventory: accepted, rows: identityRows(rows, utc), record }, identities));
          const [claims] = await tx.execute<{ n: string }>(sql`
            SELECT count(*)::text AS n FROM ONLY refref_guard.transfer_receipt WHERE snapshot=${snapshot}
              AND source_table='public.participant' AND detail->>'firstPurchaseEventId' IS NOT NULL`);
          ensure(claims?.n === String(history.claims.length));
          await stage(historyTables, (rows, record) => importHistory(tx, {
            inventory: accepted, mapping: history, rows: historyRows(rows, utc), record,
            firstClaim: (projectId, buyerId) => firstClaim(tx, snapshot, projectId, buyerId),
          }));
          await stage(financeTables, (rows, record) => importFinance(tx,
            { inventory: accepted, rows: financeRows(rows, utc), mapping: finance, record }));
          ensure(hash.digest() === evidence.sourceDigest);
          await finalizeIdentityPolicies(tx, accepted, identities, history);
          await finalizeHistory(tx, history);
          // Force all FK and purchase constraints before sealing the target.
          await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
          const sealed = await targetDigest(tx);
          await tx.execute(sql`INSERT INTO refref_guard.transfer_completion (snapshot, manifest, target_digest)
            VALUES (${snapshot}, ${manifest}, ${sealed})`);
        }, { isolationLevel: 'serializable' });
      } finally { await writer.$client.end(); }
    });
  }
  return verify(source, target, { evidence, inventory, snapshot, manifest, identities, history, finance });
}
