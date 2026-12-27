import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { FrozenPurchase } from '@refref/api-contracts/v1';
import { partnerSchema as p, schema, settlementSchema as s, type DBType } from '@refref/coredb';
import type { PartnerKey } from '@refref/types';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { expect, it, onTestFinished, vi } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { createTenantWorld, createWorkspaceProject, migratedDatabase, tableChecksums } from '../../coredb/test/tenant-world.js';
import { enrollPartnerReferrer, recordMinorPurchase, resolveReferralCode } from '../src/index.js';
import { claimPayout, completePayout, rejectPayout, requestPayout } from '../src/partner/payouts.js';
import { wallet } from '../src/partner/settlement.js';
import { serverNow } from '../src/programs.js';
import { signHandoff, verifyHandoff } from '../src/tokens.js';
import { hold } from './helpers.js';
import { createApprovedFixture } from './partner-program-fixture.js';
import { settlementAccount } from './partner-settlement-fixture.js';
import { accepted } from './tenant-facts.js';
import { legacyFixture } from './transfer-source.js';

const { recoveryPath, missingPurchases, checkRecovery } = createRequire(import.meta.url)('../../../scripts/cutover.mjs') as {
  recoveryPath(stop: object): 'F' | 'forward';
  missingPurchases(accepted: object[], callbacks: object[], purchases: object[]): string[];
  checkRecovery(stop: object, observed: object): void;
};

// A frozen checkout, resolved through the same program and grant as a merchant.
async function checkout(db: DBType, actorId: string, ownerUserId: string) {
  const { workspaceId, projectId } = await createWorkspaceProject(db.$client, 'shop');
  await db.insert(schema.workspaceMember).values({ workspaceId, userId: actorId, role: 'owner' });
  await db.insert(p.projectPolicy).values({ projectId, ingress: 'partner', customerKind: 'group' });
  const programId = await createApprovedFixture(db, workspaceId, projectId, actorId, true);
  const seller = await accepted(db, enrollPartnerReferrer({ workspaceId, kind: 'user', id: actorId }, {
    projectId, programId, ownerUserId, externalOwnershipVerified: true, evidence: 'Synthetic seller',
  }));
  const key: PartnerKey = { id: 'frozen-checkout', issuedBy: actorId, grant: { projectId, programId, workspaceId,
    environment: 'live', actions: ['resolve', 'purchase'] } };
  async function resolve(reader: DBType, orderId: string): Promise<FrozenPurchase> {
    const userId = `buyer-${orderId}`;
    const input = { productId: projectId, programId, customerExternalId: userId, code: seller.code };
    const terms = await accepted(reader, resolveReferralCode(key, input));
    const { codeId, canonicalCode, referrerParticipantId, currency, calculationVersion, firstPaidOnly, buyerDiscount, commission } = terms;
    const timestamp = (await reader.transaction(serverNow)).toISOString();
    return { productId: projectId, programId, timestamp, payload: { userId, orderId, currency, orderAmountMinor: 101,
      customer: { name: 'Buyer', email: `${userId}@example.invalid` }, referralSnapshot: { schemaVersion: 1,
        attribution: { productId: projectId, programId, referrerParticipantId, codeId, codeValue: canonicalCode },
        acceptedAt: timestamp, calculationVersion, firstPaidOnly, offerVersion: 'a'.repeat(64), buyerDiscount, commission,
        pricing: { currency, planCode: 'base', priceVersion: 'v1', baseAmountMinor: 101, discountAmountMinor: 0,
          payableAmountMinor: 101, buyerDiscountApplicable: false, buyerDiscountReason: null } } } };
  }
  return { key, resolve };
}

// These are three run-owned databases on the isolated test server, NOT a
// production role fence, H/bank, or proof of a physical backup or release.
it.each([1, 2])('cutover drill %i: reissue before writes; after a charge fix forward without paying twice', async () => {
  const runner = await startPostgres();
  onTestFinished(() => runner.close());
  vi.stubEnv('PAYOUT_MANUAL_EXECUTION_NAMESPACE', 'synthetic');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const fork = await legacyFixture(runner, 'fork', 8);
  const target = await migratedDatabase(runner, 'target');
  await runner.createDatabase('inbox');
  const inbox = runner.connect('inbox');
  const db = drizzle(target, { schema });
  const world = await createTenantWorld(target);
  const { users, p1 } = world;
  const { key, resolve } = await checkout(db, users.ownerA.userId, users.memberA.userId);
  const actor = { workspaceId: world.workspaceA, id: users.adminA.userId, kind: 'user' as const };
  const old = randomUUID(), session = randomUUID();
  await fork.sql`INSERT INTO public."user"(id,name,email,email_verified) VALUES ('seller','Example','seller@example.invalid',true)`;
  await fork.sql`INSERT INTO public.session(id,user_id,token,expires_at,created_at,updated_at)
    VALUES ('old','seller',${session},now()+interval '1 day',now(),now())`;
  await fork.sql`INSERT INTO org(id,name,slug) VALUES (${world.workspaceA},'Shop','shop')`;
  await fork.sql`INSERT INTO product(id,name,org_id) VALUES (${p1.projectId},'Shop',${world.workspaceA})`;
  await fork.sql`INSERT INTO product_secret(id,product_id,client_id,client_secret) VALUES ('old',${p1.projectId},'former',${old})`;
  const touch = { id: p1.touchId, projectId: p1.projectId, occurredAt: new Date() };
  const obsolete = await signHandoff(old, touch);
  const current = await signHandoff(p1.clientSecret, touch);
  await inbox`CREATE TABLE config(route text PRIMARY KEY)`;
  await inbox`CREATE TABLE orders(id text PRIMARY KEY, body jsonb NOT NULL)`;
  await inbox`CREATE TABLE callbacks(id text PRIMARY KEY REFERENCES orders, status text, charge text, minor bigint)`;
  const clients = { F: fork.sql, forward: target };
  async function save(id: string) {
    const body = await resolve(drizzle(clients.forward, { schema }), id);
    await inbox`INSERT INTO orders VALUES (${id},${JSON.stringify(body)}::text::jsonb)`;
  }
  await save('cancelled');
  let frozen = await tableChecksums(target);
  type Path = keyof typeof clients;
  // Enforce read-only defaults on fresh pools; no role or cluster changes.
  async function reconnect(path: Path, readOnly: boolean) {
    const client = clients[path];
    const [row] = await client<{ name: string }[]>`SELECT current_database() AS name`;
    await client.end();
    const name = inbox(row!.name);
    if (readOnly) await inbox`ALTER DATABASE ${name} SET default_transaction_read_only = on`;
    else await inbox`ALTER DATABASE ${name} RESET default_transaction_read_only`;
    clients[path] = runner.connect(path === 'F' ? 'fork' : 'target');
  }
  async function writers() {
    const result: Path[] = [];
    for (const [path, client] of Object.entries(clients)) {
      try {
        // Both schemas have users. Even a zero-row UPDATE must be denied.
        await client`UPDATE public."user" SET name=name WHERE false`;
        result.push(path as Path);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === '25006')) throw error;
      }
    }
    return result;
  }
  const worker = (path: Path) => hold(drizzle(clients[path], { schema }), async tx => {
    await tx.execute(sql`SELECT set_config('application_name',${`drill-${path}`},true)`);
    await tx.execute(path === 'F' ? sql`SELECT id FROM public.payout WHERE status='processing'`
      : sql`SELECT id FROM partner.payout WHERE status='processing'`);
  });
  async function activity() {
    const names = await Promise.all(Object.values(clients).map(async c =>
      (await c<{ name: string }[]>`SELECT current_database() AS name`)[0]!.name));
    const rows = await inbox<{ app: string }[]>`SELECT application_name AS app FROM pg_stat_activity
      WHERE datname IN (${names[0]!},${names[1]!}) AND xact_start IS NOT NULL`;
    return { workers: rows.filter(r => r.app.startsWith('drill-')).map(r => r.app.slice(6)), inFlight: rows.length };
  }
  async function facts() {
    const accepted = await inbox`SELECT body->>'productId' AS "projectId", body->>'programId' AS "programId", id AS "orderId",
      body#>>'{payload,currency}' AS currency, body#>>'{payload,orderAmountMinor}' AS "amountMinor" FROM orders ORDER BY id`;
    const callbacks = await inbox`SELECT body->>'productId' AS "projectId", body->>'programId' AS "programId", id AS "orderId",
      body#>>'{payload,currency}' AS currency, minor::text AS "amountMinor", status, charge AS "chargeId"
      FROM callbacks JOIN orders USING(id) ORDER BY id`;
    const purchases = await clients.forward`SELECT project_id AS "projectId", program_id AS "programId",
      external_resource_id AS "orderId", currency, paid_minor::text AS "amountMinor" FROM partner.purchase`;
    return { accepted: [...accepted], callbacks: [...callbacks], purchases: [...purchases] };
  }
  const stop = async () => ({ frozen, current: await tableChecksums(clients.forward), writers: await writers(),
    ...await activity(), ...await facts(), externalEffects: 0,
    clients: [{ sourceId: 'old', clientId: 'former', workspaceId: world.workspaceA, environment: 'live',
      access: { projectId: p1.projectId, purpose: 'handoff' }, expiresAt: null }] });
  const routes = async () => (await inbox<{ route: string }[]>`SELECT route FROM config`).map(r => r.route);
  const replacement = randomUUID();
  async function observe(path: Path) {
    const [stale] = path === 'F'
      ? await clients.F`SELECT count(*)::int + (SELECT count(*)::int FROM public.session WHERE token=${session}) AS n
          FROM product_secret WHERE client_secret=${old}`
      : await clients.forward`SELECT count(*)::int + (SELECT count(*)::int FROM public.session WHERE token=${session}) AS n
          FROM project_secret WHERE client_secret=${old}`;
    const [pending] = path === 'F'
      ? await clients.F`SELECT count(*)::int AS n FROM payout WHERE status='processing'`
      : await clients.forward`SELECT count(*)::int AS n FROM partner.payout WHERE status='processing'`;
    const ready = path === 'F'
      ? await clients.F`SELECT client_id, client_secret, product_id AS project_id, org_id AS workspace_id, 'live' AS environment
          FROM product_secret s JOIN product p ON s.product_id=p.id WHERE p.id=${p1.projectId}`
      : await clients.forward`SELECT client_id, client_secret, project_id, workspace_id, environment
          FROM project_secret s JOIN project p ON s.project_id=p.id WHERE p.id=${p1.projectId}`;
    const handover = ready.map(row => ({ sourceId: 'old', clientId: 'former', keyId: row.client_id,
      workspaceId: row.workspace_id, environment: row.environment, oldValid: stale!.n !== 0,
      newValid: path === 'F' ? row.client_secret === replacement : row.client_secret === p1.clientSecret,
      access: { projectId: row.project_id, purpose: 'handoff' }, expiresAt: null }));
    return { ...await facts(), ...await activity(), writers: await writers(), routes: await routes(), handover,
      processing: pending!.n, staleAccess: stale!.n, ready: ready.length === 1 };
  }

  await reconnect('forward', true);
  await reconnect('F', true);
  await inbox`INSERT INTO callbacks VALUES ('cancelled','cancelled',NULL,101)`;
  const stuck = worker('F');
  await stuck.pid;
  try {
    const blocked = await stop();
    expect(blocked.workers).toEqual(['F']);
    expect(() => recoveryPath(blocked)).toThrow(/refused/);
  } finally { await stuck.release(); }
  const before = await stop();
  expect(before.accepted).toEqual([{ projectId: key.grant.projectId, programId: key.grant.programId,
    orderId: 'cancelled', currency: 'USD', amountMinor: '101' }]);
  expect(recoveryPath(before)).toBe('F');
  await reconnect('F', false);
  const resumed = worker('F');
  await resumed.pid;
  try {
    await inbox`INSERT INTO config VALUES ('F')`;
    await clients.F`DELETE FROM product_secret WHERE id='old'`;
    const stale = await observe('F');
    expect(stale.staleAccess).toBe(1);
    expect(() => checkRecovery(before, stale)).toThrow(/refused/);
    await clients.F`DELETE FROM public.session WHERE token=${session}`;
    const unready = await observe('F');
    expect(unready.ready).toBe(false);
    expect(() => checkRecovery(before, unready)).toThrow(/refused/);
    await clients.F`INSERT INTO product_secret(id,product_id,client_id,client_secret) VALUES ('new',${p1.projectId},'new',${replacement})`;
    checkRecovery(before, await observe('F'));
  } finally { await resumed.release(); }

  // Two accepted orders span the next freeze. Unknown bank state and a
  // one-minor discrepancy each block even before the first local posting.
  await inbox`DELETE FROM config`;
  await reconnect('F', true);
  await reconnect('forward', false);
  await save('one');
  await save('two');
  const live = drizzle(clients.forward, { schema });
  const account = await settlementAccount(live, p1, users.memberA.userId);
  await live.insert(p.commission).values({ ...account.credit, id: 'earned', amountMinor: 100n });
  const requested = await live.transaction(tx => requestPayout(tx, users.memberA.userId, account.request));
  const payout = { projectId: p1.projectId, id: requested.id };
  await live.transaction(tx => claimPayout(tx, actor, payout));
  frozen = await tableChecksums(clients.forward);
  await reconnect('forward', true);
  await inbox`INSERT INTO callbacks VALUES ('one','paid','c1',101), ('two','unknown',NULL,101)`;
  const unknown = await stop();
  expect(() => recoveryPath(unknown)).toThrow(/refused/);
  await inbox`UPDATE callbacks SET status='paid',charge='c2',minor=102 WHERE id='two'`;
  const drift = await stop();
  expect(() => recoveryPath(drift)).toThrow(/refused/);
  await inbox`UPDATE callbacks SET minor=101 WHERE id='two'`;
  expect(recoveryPath(await stop())).toBe('forward');
  await reconnect('forward', false);
  await inbox`INSERT INTO config VALUES ('forward')`;
  async function deliver(id: string) {
    expect(await routes()).toEqual(['forward']);
    const [order] = await inbox`SELECT body FROM orders JOIN callbacks USING(id) WHERE id=${id} AND status='paid'`;
    return accepted(drizzle(clients.forward, { schema }), recordMinorPurchase(key, order!.body));
  }
  const lost = await deliver('one');
  expect(lost.duplicate).toBe(false);
  await reconnect('forward', true);
  const after = await stop();
  expect(recoveryPath(after)).toBe('forward');
  const missing = missingPurchases(after.accepted, after.callbacks, after.purchases);
  expect(missing).toEqual(['two']);
  await reconnect('forward', false);
  const restarted = drizzle(clients.forward, { schema });
  const running = worker('forward');
  await running.pid;
  try {
    await expect(restarted.transaction(tx => verifyHandoff(tx, p1.projectId, obsolete))).rejects.toMatchObject({ code: 'invalid' });
    await expect(restarted.transaction(tx => verifyHandoff(tx, world.p3.projectId, current))).rejects.toMatchObject({ code: 'invalid' });
    expect(await restarted.transaction(tx => verifyHandoff(tx, p1.projectId, current))).toMatchObject({ sub: p1.touchId });
    for (const id of missing) expect((await deliver(id)).duplicate).toBe(false);
    // Independent fault injection, not part of the missing-only replay:
    // another sender retries the first charge after losing its ACK.
    expect(await deliver('one')).toEqual({ ...lost, duplicate: true });
    expect(await restarted.$count(p.purchase)).toBe(2);
    expect(await restarted.$count(p.firstClaim)).toBe(2);
    expect(await restarted.select({ amount: p.commission.amountMinor }).from(p.commission)
      .where(eq(p.commission.projectId, key.grant.projectId))).toEqual([{ amount: 10n }, { amount: 10n }]);
    const processing = await observe('forward');
    expect(() => checkRecovery(after, processing)).toThrow(/refused/);
    await expect(restarted.transaction(tx => rejectPayout(tx, actor, { ...payout, reason: 'timeout',
      transferNotExecutedVerified: false }))).rejects.toMatchObject({ code: 'conflict' });
    const proof = { ...payout, idempotencyKey: 'receipt', amountMinor: '100', currency: 'RUB' as const,
      completedAt: (await restarted.transaction(serverNow)).toISOString(), externalReference: 'wire', paymentAndNoRefundVerified: true as const };
    const result = await restarted.transaction(tx => completePayout(tx, actor, proof));
    expect(await restarted.transaction(tx => completePayout(tx, actor, proof))).toEqual(result);
    expect(await restarted.$count(s.payoutAction)).toBe(3);
    expect(await restarted.transaction(tx => wallet(tx, p1.projectId, account.participantId, 'RUB')))
      .toMatchObject({ completedMinor: 100n, reservedMinor: 0n, availableMinor: 0n });
    const recovered = await observe('forward');
    expect(() => checkRecovery(after, { ...recovered, handover: [] })).toThrow(/refused/);
    checkRecovery(after, recovered);
  } finally { await running.release(); }
});
