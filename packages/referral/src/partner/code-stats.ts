import type { CodeStatistics } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p } from "@refref/coredb";
import { sql } from "drizzle-orm";
import { fail, type Transaction } from "../service.js";
import { requireOwner } from "./membership.js";

type Row = {
  code_id: string; code: string; program_id: string; program_name: string; is_active: boolean;
  currency: string | null; paid_count: number; paid_minor: string;
  approved: string; pending: string; rejected: string; disbursed: string;
};

export async function codeStats(
  tx: Transaction, userId: string, projectId: string, from: Date, to: Date,
): Promise<CodeStatistics[]> {
  const duration = to.getTime() - from.getTime();
  if (!Number.isFinite(duration) || duration <= 0 || duration > 366 * 86_400_000)
    fail("invalid", "Choose an interval of at most 366 days.");
  const participantId = await requireOwner(tx, userId, projectId, "not_found");
  // P03's payment root proves the paid amount; the immutable outcome, not a
  // classic display-status edit, proves processing. Never sum across a reward join.
  const rows = await tx.execute<Row>(sql`
    WITH owned AS (
      SELECT c.id, c.code, c.program_id, c.is_active, g.name AS program_name
      FROM ${p.code} c JOIN ${p.program} g ON g.project_id=c.project_id AND g.id=c.program_id
      WHERE c.project_id=${projectId} AND c.participant_id=${participantId}
    ), paid AS (
      SELECT e.id, e.program_id, e.code_id, b.currency, b.paid_minor
      FROM ${p.event} e JOIN owned c ON c.id=e.code_id AND c.program_id=e.program_id
      JOIN ${p.purchase} b ON b.project_id=e.project_id AND b.program_id=e.program_id AND b.event_id=e.id
      WHERE e.project_id=${projectId} AND e.mode='frozen' AND b.mode='frozen'
        AND e.transport='api' AND e.outcome='processed'
        AND e.occurred_at >= ${from.toISOString()}::timestamptz AND e.occurred_at < ${to.toISOString()}::timestamptz
    ), totals AS (
      SELECT code_id, currency, count(*)::int AS paid_count, sum(paid_minor)::text AS paid_minor
      FROM paid GROUP BY code_id, currency
    ), rewards AS (
      SELECT e.code_id, e.currency,
        sum(w.amount_minor) FILTER (WHERE w.initial_status='approved' AND w.disbursed_at IS NULL) AS approved,
        sum(w.amount_minor) FILTER (WHERE w.initial_status='pending_disbursal' AND w.disbursed_at IS NULL) AS pending,
        sum(w.amount_minor) FILTER (WHERE w.initial_status='rejected' AND w.disbursed_at IS NULL) AS rejected,
        sum(w.amount_minor) FILTER (WHERE w.initial_status='disbursed' OR w.disbursed_at IS NOT NULL) AS disbursed
      FROM paid e JOIN ${p.commission} w ON w.project_id=${projectId} AND w.program_id=e.program_id
        AND w.event_id=e.id AND w.currency=e.currency
      WHERE w.participant_id=${participantId} AND w.type='cash'
      GROUP BY e.code_id, e.currency
    )
    SELECT c.id AS code_id, c.code, c.program_id, c.program_name, c.is_active, t.currency, t.paid_count, t.paid_minor,
      coalesce(r.approved,0)::text AS approved, coalesce(r.pending,0)::text AS pending,
      coalesce(r.rejected,0)::text AS rejected, coalesce(r.disbursed,0)::text AS disbursed
    FROM owned c LEFT JOIN totals t ON t.code_id=c.id
    LEFT JOIN rewards r ON r.code_id=t.code_id AND r.currency=t.currency
    ORDER BY c.program_name, c.id, t.currency`);
  const result: CodeStatistics[] = [];
  for (const row of rows) {
    let item = result.at(-1);
    if (item?.codeId !== row.code_id) {
      item = { codeId: row.code_id, code: row.code, programId: row.program_id, programName: row.program_name,
        isActive: row.is_active, metrics: [] };
      result.push(item);
    }
    if (row.currency !== null) item.metrics.push({
      currency: row.currency, paidPurchases: row.paid_count, paidAmountMinor: BigInt(row.paid_minor),
      pendingMinor: BigInt(row.pending), approvedMinor: BigInt(row.approved),
      rejectedMinor: BigInt(row.rejected), disbursedMinor: BigInt(row.disbursed),
    });
  }
  return result;
}
