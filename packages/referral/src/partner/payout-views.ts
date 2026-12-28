import {
  payoutViewContracts, type ConsoleRequest, type ConsoleResponse, type PortalRequest, type PortalResponse,
} from "@refref/api-contracts/apps/v1";
import { partnerInstalled, partnerSchema as p, settlementSchema as s } from "@refref/coredb";
import { referralIdentifierSchema } from "@refref/types";
import { and, asc, count, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { decodeCursor, encodeCursor } from "../cursor.js";
import { fail, fingerprint, type Transaction } from "../service.js";
import { admin, project } from "./admission.js";
import { requireOwner } from "./membership.js";
import { walletStatements } from "./settlement.js";

const { commissionNet: c, payout: b, payoutRecipient: r } = s;
// A historical approval with a payment timestamp has already been delivered.
const status = sql<PortalResponse<"commissions">["items"][number]["status"]>`case when ${c.disbursedAt} is not null then 'disbursed' else ${c.status} end`;

export async function ownerWallet(tx: Transaction, userId: string, { projectId, editRecipient }: PortalRequest<"wallet">) {
  const participantId = await requireOwner(tx, userId, projectId, "not_found");
  const balances = await walletStatements(tx, projectId, participantId);
  // Unknown amounts in old non-cash rows must not turn into zero or a partial sum.
  const categories = await tx.select({ currency: c.currency, type: c.type, status, count: count(),
    originalMinor: sql<bigint | null>`case when count(${c.originalMinor})=count(*) then sum(${c.originalMinor}) end`.mapWith(BigInt),
    adjustedMinor: sql`sum(${c.adjustedMinor})`.mapWith(BigInt),
    netMinor: sql<bigint | null>`case when count(${c.netMinor})=count(*) then sum(${c.netMinor}) end`.mapWith(BigInt),
  }).from(c).where(and(eq(c.projectId, projectId), eq(c.participantId, participantId)))
    .groupBy(c.currency, c.type, status).orderBy(asc(c.currency), asc(c.type), asc(status));
  if (!editRecipient) return { balances, categories };
  const [current] = await tx.select({ recipient: r.recipient }).from(r)
    .where(and(eq(r.projectId, projectId), eq(r.participantId, participantId)));
  const recipient = current?.recipient;
  return { balances, categories, recipient: recipient ? { name: recipient.name, details: recipient.details } : null };
}

const pageSize = 20;
const position = z.strictObject({ scope: z.string(), id: referralIdentifierSchema });

// Read the anchor in the authorized set, retaining PostgreSQL microseconds.
async function boundary(tx: Transaction, table: typeof b | typeof c, filter: SQL | undefined, scope: string, cursor?: string) {
  if (!cursor) return;
  const anchor = decodeCursor(cursor, position);
  if (anchor.scope !== scope) fail("invalid", "Invalid history cursor.");
  const [row] = await tx.select({ at: sql<string>`${table.createdAt}::text` }).from(table)
    .where(and(filter, eq(table.id, anchor.id)));
  if (!row) fail("invalid", "History changed. Refresh the list.");
  return sql`(${table.createdAt}, ${table.id}) < (${row.at}::timestamptz, ${anchor.id})`;
}

function page<T extends { id: string }>(items: T[], scope: string) {
  if (items.length <= pageSize) return { items, nextCursor: null };
  items.pop();
  return { items, nextCursor: encodeCursor({ scope, id: items[pageSize - 1]!.id }) };
}

export async function ownerCommissions(tx: Transaction, userId: string, input: PortalRequest<"commissions">) {
  const { projectId, cursor, currency, programId } = input;
  const participantId = await requireOwner(tx, userId, projectId, "not_found");
  const scope = fingerprint(["commissions", projectId, participantId, currency, programId, input.status]);
  const filter = and(eq(c.projectId, projectId), eq(c.participantId, participantId),
    currency && eq(c.currency, currency), programId ? eq(c.programId, programId) : undefined,
    input.status && eq(status, input.status));
  const after = await boundary(tx, c, filter, scope, cursor);
  const rows = await tx.select({ id: c.id, type: c.type, status, currency: c.currency, programId: c.programId,
    programName: p.program.name, ruleId: c.ruleId, eventId: c.eventId, createdAt: c.createdAt, disbursedAt: c.disbursedAt,
    originalMinor: c.originalMinor, adjustedMinor: c.adjustedMinor, netMinor: c.netMinor,
  }).from(c).innerJoin(p.program, and(eq(p.program.projectId, c.projectId), eq(p.program.id, c.programId)))
    .where(and(filter, after)).orderBy(desc(c.createdAt), desc(c.id)).limit(pageSize + 1);
  return page(rows, scope);
}

// At most three transitions per payout. Read them with the same snapshot as
// the status and never include the recipient or the action's evidence JSON.
const a = s.payoutAction;
type Audit = ConsoleResponse<"partner.payouts">["items"][number]["audit"];
export const payoutAudit = sql<Audit>`(select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
  'actorId', ${a.actorId}, 'status', ${a.status}, 'at', ${a.createdAt},
  'reason', case when ${a.status}='rejected' then ${b.reason} end)) order by ${a.sequence})
  from ${a} where ${a.projectId}=${b.projectId} and ${a.payoutId}=${b.id})`;

type PayoutFilters = ConsoleRequest<"partner.payouts"> & { projectId: string };
async function payouts(tx: Transaction, { projectId, participantId, currency, status, cursor }: PayoutFilters, actorId?: string) {
  const scope = fingerprint(["payouts", actorId, projectId, participantId, currency, status]);
  const filter = and(eq(b.projectId, projectId), participantId ? eq(b.participantId, participantId) : undefined,
    currency && eq(b.currency, currency), status && eq(b.status, status));
  const after = await boundary(tx, b, filter, scope, cursor);
  const audit = actorId ? payoutAudit : sql<null>`null`;
  const rows = await tx.select({ id: b.id, projectId: b.projectId, participantId: b.participantId, status: b.status,
    currency: b.currency, amountMinor: b.amountMinor, createdAt: b.createdAt, completedAt: b.completedAt,
    assignedTo: actorId ? b.assignedTo : sql<null>`null`, audit,
    executionMethod: b.executionMethod, provider: b.provider, externalReference: b.externalReference,
  }).from(b).where(and(filter, after)).orderBy(desc(b.createdAt), desc(b.id)).limit(pageSize + 1);
  const { items, nextCursor } = page(rows, scope);
  return { nextCursor, items: items.map(({ audit, executionMethod, provider, externalReference, ...row }) => ({
    ...row, amountMinor: row.amountMinor.toString(), createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    ...(executionMethod && provider && { executionMethod, provider }),
    ...(externalReference && { externalReference }), ...(audit && { audit }),
  })) };
}

export async function ownerPayouts(tx: Transaction, userId: string, input: PortalRequest<"payouts">) {
  const participantId = await requireOwner(tx, userId, input.projectId, "not_found");
  return payouts(tx, { ...input, participantId });
}

export const partnerPayouts = admin(payoutViewContracts["partner.payouts"].request.extend(project), async (tx, input, actor) => {
  if (!await partnerInstalled(tx)) fail("not_found", "Partner history is unavailable.");
  return payouts(tx, input, actor.id);
});
