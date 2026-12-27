import type { CodeStatistics } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, settlementSchema as s } from "@refref/coredb";
import { sql } from "drizzle-orm";
import { fail, type Transaction } from "../service.js";
import { requireOwner } from "./membership.js";

type Row = {
  code_id: string; code: string; program_id: string; program_name: string; is_active: boolean;
  mode: "frozen" | "offer" | null; currency: string | null; paid_count: number; paid_minor: string;
  adjusted_paid_minor: string; net_paid_minor: string; adjusted_minor: string; net_minor: string;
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
      SELECT e.id, e.program_id, e.code_id, e.mode, b.currency, b.paid_minor,
        coalesce((SELECT a.remaining_paid_minor FROM ${s.adjustment} a
          WHERE a.project_id=b.project_id AND a.purchase_id=b.id AND a.state='applied'
          ORDER BY a.application_sequence DESC LIMIT 1), b.paid_minor) AS net_paid_minor
      FROM ${p.event} e JOIN owned c ON c.id=e.code_id AND c.program_id=e.program_id
      JOIN ${p.purchase} b ON b.project_id=e.project_id AND b.program_id=e.program_id AND b.event_id=e.id
      WHERE e.project_id=${projectId} AND e.mode IN ('frozen','offer') AND b.mode=e.mode
        AND e.transport='api' AND e.outcome='processed'
        AND (e.mode='frozen' OR EXISTS (SELECT FROM ${p.application} a
          WHERE a.project_id=b.project_id AND a.purchase_id=b.id AND a.kind='paid' AND a.invoice_id=b.external_resource_id))
        AND e.occurred_at >= ${from.toISOString()}::timestamptz AND e.occurred_at < ${to.toISOString()}::timestamptz
    ), totals AS (
      SELECT code_id, mode, currency, count(*)::int AS paid_count, sum(paid_minor)::text AS paid_minor,
        sum(net_paid_minor-paid_minor)::text AS adjusted_paid_minor, sum(net_paid_minor)::text AS net_paid_minor
      FROM paid GROUP BY code_id, mode, currency
    ), rewards AS (
      SELECT e.code_id, e.mode, e.currency, sum(w.adjusted_minor) AS adjusted_minor, sum(w.net_minor) AS net_minor,
        sum(w.net_minor) FILTER (WHERE w.status='approved' AND w.disbursed_at IS NULL) AS approved,
        sum(w.net_minor) FILTER (WHERE w.status='pending_disbursal' AND w.disbursed_at IS NULL) AS pending,
        sum(w.net_minor) FILTER (WHERE w.status='rejected' AND w.disbursed_at IS NULL) AS rejected,
        sum(w.net_minor) FILTER (WHERE w.status='disbursed' OR w.disbursed_at IS NOT NULL) AS disbursed
      FROM paid e JOIN ${s.commissionNet} w ON w.project_id=${projectId} AND w.program_id=e.program_id
        AND w.event_id=e.id AND w.currency=e.currency
      WHERE w.participant_id=${participantId} AND w.type='cash'
      GROUP BY e.code_id, e.mode, e.currency
    )
    SELECT c.id AS code_id, c.code, c.program_id, c.program_name, c.is_active, t.mode, t.currency, t.paid_count, t.paid_minor,
      t.adjusted_paid_minor, t.net_paid_minor, coalesce(r.adjusted_minor,0)::text AS adjusted_minor, coalesce(r.net_minor,0)::text AS net_minor,
      coalesce(r.approved,0)::text AS approved, coalesce(r.pending,0)::text AS pending,
      coalesce(r.rejected,0)::text AS rejected, coalesce(r.disbursed,0)::text AS disbursed
    FROM owned c LEFT JOIN totals t ON t.code_id=c.id
    LEFT JOIN rewards r ON r.code_id=t.code_id AND r.mode=t.mode AND r.currency=t.currency
    ORDER BY c.program_name, c.id, t.currency, t.mode`);
  const result: CodeStatistics[] = [];
  for (const row of rows) {
    let item = result.at(-1);
    if (item?.codeId !== row.code_id) {
      item = { codeId: row.code_id, code: row.code, programId: row.program_id, programName: row.program_name,
        isActive: row.is_active, metrics: [] };
      result.push(item);
    }
    if (row.currency !== null && row.mode !== null) item.metrics.push({
      mode: row.mode, currency: row.currency, paidPurchases: row.paid_count, paidAmountMinor: BigInt(row.paid_minor),
      adjustedPaidMinor: BigInt(row.adjusted_paid_minor), netPaidMinor: BigInt(row.net_paid_minor),
      adjustedMinor: BigInt(row.adjusted_minor), netMinor: BigInt(row.net_minor),
      pendingMinor: BigInt(row.pending), approvedMinor: BigInt(row.approved),
      rejectedMinor: BigInt(row.rejected), disbursedMinor: BigInt(row.disbursed),
    });
  }
  return result;
}
