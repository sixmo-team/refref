import { useMemo } from "react";
import type { ConsoleResponse } from "@refref/api-contracts/apps/v1";
import type { ProgramKind } from "@refref/types";
import { quantityText, type Money } from "@refref/ui/lib/format";
import { useConsoleQuery } from "./console";
import { groupById, useWindowPages } from "./customer-rows";
import { participantName } from "./referral-rows";

type Participant = ConsoleResponse<"participants.getAll">[number];
type Purchase = ConsoleResponse<"events.purchases">[number];
type Adjustment = ConsoleResponse<"rewards.adjustments">[number];
export type Reward = ConsoleResponse<"rewards.getAll">[number];

/** A Reward with the names, Program, purchase, and adjustments the list shows. */
export interface RewardRow {
  reward: Reward;
  beneficiary: Participant | undefined;
  /** The participant of the Event: the referred customer, or the member. */
  subject: Participant | undefined;
  programName: string;
  programKind: ProgramKind | undefined;
  /** The purchase, when it is among the 100 newest. */
  purchase: Purchase | undefined;
  /** Refund adjustments, from the 100 newest. */
  adjustments: Adjustment[];
  /** False when the 100 newest adjustments may miss older ones. */
  adjustmentsComplete: boolean;
}

/**
 * The rows of the Rewards page: the newest 250 Rewards, joined on the client
 * with participants, Programs, the newest purchases, and the newest
 * adjustments. The next page loads only when the previous one was full.
 */
export function useRewardRows(projectId: string) {
  const rewards = useWindowPages("rewards.getAll", projectId);
  const participants = useWindowPages("participants.getAll", projectId);
  const programs = useConsoleQuery("program.getAll", {}, projectId);
  const purchases = useConsoleQuery(
    "events.purchases",
    { offset: 0 },
    projectId,
  );
  const adjustments = useConsoleQuery(
    "rewards.adjustments",
    { offset: 0 },
    projectId,
  );

  const queries = [rewards, programs, purchases, adjustments, participants];
  const error = queries.find((query) => query.error)?.error ?? null;
  const isLoading = queries.some((query) => query.isLoading);
  const rows = useMemo(
    () => isLoading || error ? undefined : joinRows(
      rewards.rows, participants.rows, programs.data ?? [], purchases.data ?? [], adjustments.data ?? [],
    ),
    [isLoading, error, rewards.rows, participants.rows, programs.data, purchases.data, adjustments.data],
  );
  return {
    rows,
    programs: programs.data ?? [],
    /** True when more Rewards exist than the page loaded. */
    truncated: !isLoading && !error && !rewards.complete,
    isLoading,
    error,
  };
}

function joinRows(
  rewardRows: Reward[],
  participants: Participant[],
  programs: ConsoleResponse<"program.getAll">,
  purchases: Purchase[],
  adjustments: Adjustment[],
): RewardRow[] {
  const people = new Map(participants.map((p) => [p.id, p]));
  const programById = new Map(programs.map((p) => [p.id, p]));
  const purchaseById = new Map(purchases.map((p) => [p.id, p]));
  // `rewards.adjustments` returns the 100 newest adjustments.
  const adjustmentsComplete = adjustments.length < 100;
  const byReward = groupById(adjustments, adjustment => adjustment.rewardId);
  // A page can repeat a row when a new Reward shifts the offsets.
  const rewards = [
    ...new Map(rewardRows.map((reward) => [reward.id, reward])).values(),
  ];
  return rewards.map((reward) => {
    const program = programById.get(reward.programId);
    return {
      reward,
      beneficiary: people.get(reward.beneficiaryParticipantId),
      subject: people.get(reward.participantId),
      programName: program?.name ?? "Program",
      programKind: program?.kind,
      purchase: reward.purchaseId
        ? purchaseById.get(reward.purchaseId)
        : undefined,
      adjustments: byReward.get(reward.id) ?? [],
      adjustmentsComplete,
    };
  });
}

/** The role of a beneficiary in operator words. */
export const roleLabel = (role: Reward["beneficiaryRole"]) =>
  role === "referrer" ? "Referrer" : role === "referee" ? "Referred" : "Member";

/** The benefit kind in operator words. */
const benefitLabels: Record<Reward["benefitKind"], string> = {
  cash: "Cash",
  credit: "Account credit",
  discount: "Discount",
  custom: "Custom",
};
export const benefitLabel = (kind: Reward["benefitKind"]) =>
  benefitLabels[kind];

/**
 * "500 MB of storage" of a custom Reward, from the unit names that its
 * snapshot keeps from the time it was earned.
 */
export function customRewardText(
  snapshot: Reward["typedBenefitSnapshot"],
): string | undefined {
  const { kind, quantity, unitName, unitNamePlural } = snapshot ?? {};
  return kind === "fixed_quantity" &&
    typeof quantity === "number" &&
    typeof unitName === "string" &&
    typeof unitNamePlural === "string"
    ? quantityText(quantity, { name: unitName, namePlural: unitNamePlural })
    : undefined;
}

/** The earned amount of a cash or credit Reward; undefined for a discount. */
export const earnedMoney = (reward: Reward): Money | undefined =>
  reward.amountMinor !== null && reward.currency !== null
    ? {
        amount: reward.amountMinor,
        currency: reward.currency,
        exponent: reward.currencyExponent ?? 2,
      }
    : undefined;

/** The net amount: the earned amount plus adjustments, 0 after a void. */
export const netMoney = (reward: Reward): Money | undefined =>
  reward.netAmountMinor !== null && reward.currency !== null
    ? {
        amount: reward.netAmountMinor,
        currency: reward.currency,
        exponent: reward.currencyExponent ?? 2,
      }
    : undefined;

/**
 * The net amount that a void took away: the earned amount plus the loaded
 * refund adjustments, which is the net just before the void. The voided
 * Reward's own net is 0. A refund older than the 100 newest adjustments is
 * missing, so the amount can be too high then.
 */
export function voidedNetMoney(row: RewardRow): Money | undefined {
  const earned = earnedMoney(row.reward);
  if (!row.reward.void || !earned) return undefined;
  const adjusted = row.adjustments.reduce(
    (sum, adjustment) => sum + adjustment.signedAmountMinor,
    0n,
  );
  return { ...earned, amount: earned.amount + adjusted };
}

/**
 * A non-cash benefit in words, from `typedBenefitSnapshot`: "20% off" for a
 * percentage discount, "500 MB of storage" for a custom reward, else the
 * benefit kind.
 */
export function nonCashLabel(
  reward: Pick<Reward, "typedBenefitSnapshot" | "benefitKind">,
): string {
  const rateBps = reward.typedBenefitSnapshot?.rateBps;
  if (typeof rateBps === "number") return `${rateBps / 100}% off`;
  return (
    customRewardText(reward.typedBenefitSnapshot) ??
    benefitLabel(reward.benefitKind)
  );
}

/**
 * What the Reward was for: "Ben Okafor's purchase" for a referrer, "Own
 * purchase" when the beneficiary is the participant of the Event. A
 * referrer or referee rule fires on a signup or a purchase; a loyalty rule
 * can fire on another Event, which the Reward row does not name.
 */
export function forLabel(row: RewardRow): string {
  const { reward } = row;
  const event = reward.purchaseId
    ? "purchase"
    : reward.beneficiaryRole === "subject"
      ? "qualifying event"
      : "signup";
  return reward.beneficiaryParticipantId === reward.participantId
    ? `Own ${event}`
    : `${participantName(row.subject, reward.participantId)}'s ${event}`;
}

/** The void reason codes of `rewards.void` in operator words. */
export const voidReasons = [
  { value: "fraud", label: "Fraud" },
  { value: "duplicate", label: "Duplicate" },
  { value: "operator_error", label: "Operator error" },
  { value: "other", label: "Other" },
] as const;
