import { useMemo } from "react";
import type { ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { useConsoleQuery } from "./console";
import { uniqueById } from "./customer-rows";

type Referral = ConsoleResponse<"referrals.getAll">[number];
type Facts = NonNullable<Referral["facts"]>;
type Program = ConsoleResponse<"program.getAll">[number];

export type ReferralStage = "Signed up" | "Signed up or later" | "Purchased";
export const unknownStageNote = "Purchase history is incomplete. This referral may have paid.";

export function referralStage(facts: { purchaseCount: number; known?: boolean } | undefined): ReferralStage {
  return facts?.purchaseCount ? "Purchased" : facts?.known ? "Signed up" : "Signed up or later";
}

export interface ReferralRow {
  referral: Referral;
  referrer: Facts["referrer"] | undefined;
  referee: Facts["referee"] | undefined;
  programName: string;
  stage: ReferralStage;
  revenue: Facts["revenue"];
  rewards: Facts["rewards"];
}

/** A page carries its own scoped totals. Only an expanded journey loads individual facts. */
export function useReferralRows(projectId: string, offset: number) {
  const referrals = useConsoleQuery("referrals.getAll", { offset }, projectId);
  const programs = useConsoleQuery("program.getAll", {}, projectId);
  const rows = useMemo(() => referrals.data && programs.data
    ? joinReferralRows(referrals.data, programs.data) : undefined, [referrals.data, programs.data]);
  return {
    rows,
    programs: programs.data ?? [],
    isLoading: referrals.isLoading || programs.isLoading,
    error: referrals.error ?? programs.error,
  };
}

export function joinReferralRows(referrals: Referral[], programs: Program[]): ReferralRow[] {
  const names = new Map(programs.map((program) => [program.id, program.name]));
  return uniqueById(referrals).map((referral) => {
    const facts = referral.facts;
    return {
      referral, referrer: facts?.referrer, referee: facts?.referee,
      programName: names.get(referral.programId) ?? "Program",
      stage: referralStage(facts),
      revenue: facts?.revenue ?? [], rewards: facts?.rewards ?? [],
    };
  });
}

/** Unknown stages count neither as paid nor as unpaid. */
export function paidShare(rows: { stage: ReferralStage }[]) {
  const paid = rows.filter((row) => row.stage === "Purchased").length;
  const known = rows.filter((row) => row.stage !== "Signed up or later").length;
  return { paid, known };
}

export function participantName(participant: Facts["referrer"] | undefined, id: string): string {
  return participant?.name ?? participant?.externalId ?? `${id.slice(0, 10)}…`;
}
