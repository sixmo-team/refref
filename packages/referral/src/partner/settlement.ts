import { settlementContracts, type PayoutView } from "@refref/api-contracts/apps/v1";
import { partnerCurrencySchema } from "@refref/api-contracts/v1";
import { partnerSchema as p, schema, settlementSchema as s } from "@refref/coredb";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { lockProgramParticipant } from "../participants.js";
import { fail, operation, parse, type Principal, type Transaction } from "../service.js";
import { project, readProgram } from "./admission.js";
import { requirePerson } from "./membership.js";

export type Currency = PayoutView["currency"];
export type WalletKey = { projectId: string; participantId: string; currency: Currency };
export type Balance = { eligibleMinor: bigint; reservedMinor: bigint; completedMinor: bigint; availableMinor: bigint };

// R4, after the participant locks. SQL guards use this very same key.
export async function lockWallet(tx: Transaction, { projectId, participantId, currency }:
  Pick<typeof p.commission.$inferSelect, "projectId" | "participantId" | "currency">) {
  await tx.execute(sql`select partner.lock_wallet(${projectId},${participantId},${currency})`);
}

// The SQL guard and the portal use one projection. Each sum is numeric in
// PostgreSQL: even the total of several legal bigint rows may exceed int8.
type WalletRow = {
  eligible_minor: string; reserved_minor: string; completed_minor: string; available_minor: string;
  review_hold: boolean; setoff_hold: boolean;
  programs: { programId: string; eligibleMinor: string; adjustedMinor: string }[];
};

function statement(row: WalletRow) {
  return {
    eligibleMinor: BigInt(row.eligible_minor), reservedMinor: BigInt(row.reserved_minor),
    completedMinor: BigInt(row.completed_minor), availableMinor: BigInt(row.available_minor),
    reviewHold: row.review_hold, setoffHold: row.setoff_hold,
    programs: row.programs.map(({ programId, eligibleMinor, adjustedMinor }) => ({
      programId, eligibleMinor: BigInt(eligibleMinor), adjustedMinor: BigInt(adjustedMinor),
    })),
  };
}

export async function walletStatement(tx: Transaction, projectId: string, participantId: string, currency: Currency) {
  const [row] = await tx.execute<WalletRow>(sql`SELECT * FROM partner.wallet_state(${projectId},${participantId},${currency})`);
  if (!row) throw new Error("Missing partner wallet projection.");
  return statement(row);
}

// One statement snapshot, in contract order, including currencies without earnings.
const units = sql.join(partnerCurrencySchema.options.map(unit => sql`${unit}`), sql`, `);
export async function walletStatements(tx: Transaction, projectId: string, participantId: string) {
  const rows = await tx.execute<WalletRow & { currency: Currency }>(sql`
    SELECT u.currency, w.* FROM unnest(ARRAY[${units}]::text[]) WITH ORDINALITY AS u(currency, ordinal)
    CROSS JOIN LATERAL partner.wallet_state(${projectId}, ${participantId}, u.currency) w
    ORDER BY u.ordinal`);
  return rows.map(row => ({ currency: row.currency, ...statement(row) }));
}

export async function wallet(tx: Transaction, projectId: string, participantId: string, currency: Currency): Promise<Balance> {
  const { eligibleMinor, reservedMinor, completedMinor, availableMinor } = await walletStatement(tx, projectId, participantId, currency);
  return { eligibleMinor, reservedMinor, completedMinor, availableMinor };
}

// These commands are also called inside existing transactions; never rely on
// the outer HTTP role check or a past assignment when writing evidence.
export async function settlementAdmin(tx: Transaction, actor: Principal, projectId: string) {
  if (actor.kind !== "user") fail("forbidden", "Merchant session required.");
  const { workspaceMember: m, project: g } = schema;
  const [member] = await tx.select({ id: m.id }).from(m).innerJoin(g, eq(g.workspaceId, m.workspaceId))
    .where(and(eq(m.workspaceId, actor.workspaceId), eq(m.userId, actor.id), eq(g.id, projectId), inArray(m.role, ["owner", "admin"])))
    .for("share", { of: m });
  if (!member) fail("forbidden", "Project administrator required.");
  await requirePerson(tx, actor.id);
}

const decide = settlementContracts["partner.commissionDecision"].request.extend(project);
const disburse = settlementContracts["partner.commissionDisburse"].request.extend(project);
export type Decision = z.output<typeof decide>;
type Target = z.output<typeof disburse>;

async function currentCommission(tx: Transaction, { projectId, id }: Target) {
  const c = s.commissionNet;
  const [row] = await tx.select().from(c).where(and(eq(c.projectId, projectId), eq(c.id, id)));
  if (!row) fail("not_found", "Commission not found.");
  return row;
}

export async function commissionResult(tx: Transaction, input: Target) {
  const { id, status, disbursedAt, payoutManaged } = await currentCommission(tx, input);
  return { id, status, disbursedAt: disbursedAt?.toISOString() ?? null, payoutManaged };
}

async function recordDecision(tx: Transaction, actor: Principal, input: Target, status: Decision["status"] | "disbursed") {
  const { projectId, id } = input;
  await settlementAdmin(tx, actor, projectId);
  const c = p.commission;
  const scope = and(eq(c.projectId, projectId), eq(c.id, id));
  const [fact] = await tx.select({ participantId: c.participantId, currency: c.currency, programId: c.programId }).from(c).where(scope);
  if (!fact) fail("not_found", "Commission not found.");
  const { participantId, currency, programId } = fact;
  await lockProgramParticipant(tx, projectId, participantId);
  await readProgram(tx, projectId, programId, "share");
  // Historical non-cash entries may have no currency. Never alias them to a
  // real wallet, or let a missing currency opt cash into direct delivery.
  await lockWallet(tx, { projectId, participantId, currency });
  await tx.select({ id: c.id }).from(c).where(scope).for("update");
  const row = await currentCommission(tx, input);
  if (row.disbursedAt || row.status === "disbursed") fail("conflict", "Delivered commission is immutable.");
  if (status === row.status) return;
  if (status === "disbursed") {
    if (row.status !== "approved") fail("conflict", "Approve the commission first.");
    if (row.payoutManaged) fail("forbidden", "Cash must be withdrawn by payout request.");
    if (!row.eventId || (row.type !== "cash" && row.type !== "discount")) fail("forbidden", "Unproven legacy commission.");
    const e = p.event;
    const [proof] = await tx.select({ id: e.id }).from(e).where(and(eq(e.projectId, projectId), eq(e.id, row.eventId),
      eq(e.mode, "classic"), eq(e.outcome, "processed")));
    if (!proof) fail("forbidden", "Unproven legacy commission.");
  }
  if (row.type === "cash") {
    const unit = partnerCurrencySchema.safeParse(currency);
    if (row.netMinor === null || !unit.success)
      fail("conflict", "Cash requires a reconciled currency and amount.");
    const change = status === "approved" ? row.netMinor : row.status === "approved" ? -row.netMinor : 0n;
    if (change < 0n) {
      const balance = await wallet(tx, projectId, participantId, unit.data);
      if (balance.availableMinor + change < 0n && (balance.reservedMinor > 0n || balance.completedMinor > 0n))
        fail("conflict", "Decision would remove reserved or paid earnings.");
    }
  }
  await tx.insert(s.commissionDecision).values({ projectId, commissionId: id, participantId, currency, status, actorId: actor.id });
}

export async function decideCommission(tx: Transaction, actor: Principal, input: Decision) {
  const body = parse(decide, input);
  await recordDecision(tx, actor, body, body.status);
}

export async function disburseLegacy(tx: Transaction, actor: Principal, input: Target) {
  await recordDecision(tx, actor, parse(disburse, input), "disbursed");
}

export function decidePartnerCommission(actor: Principal, input: unknown) {
  return operation(decide, actor, input, async (tx, body) => {
    await recordDecision(tx, actor, body, body.status);
    return commissionResult(tx, body);
  });
}

export function disbursePartnerCommission(actor: Principal, input: unknown) {
  return operation(disburse, actor, input, async (tx, body) => {
    await recordDecision(tx, actor, body, "disbursed");
    return commissionResult(tx, body);
  });
}
