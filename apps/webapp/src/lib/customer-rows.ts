import { useMemo } from "react";
import type {
  ConsoleOperation,
  ConsoleRequest,
  ConsoleResponse,
} from "@refref/api-contracts/apps/v1";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { mainCurrencyTotal, type Money } from "@refref/ui/lib/format";
import { consoleQuery, useConsoleQuery, useUrlWorkspaceId } from "./console";
import type { CustomersSearch } from "./search-values";

export type Customer = ConsoleResponse<"participants.getAll">[number];
type Referral = ConsoleResponse<"referrals.getAll">[number];
export type Reward = ConsoleResponse<"rewards.getAll">[number];
export type Purchase = ConsoleResponse<"events.purchases">[number];
export type PurchaseTotals = ConsoleResponse<"events.purchaseTotals">[number];
export type Program = ConsoleResponse<"program.getAll">[number];

/** The page size of core's Console lists. */
const pageSize = 50;

type PagedOperation = Extract<
  ConsoleOperation,
  "participants.getAll" | "referrals.getAll" | "rewards.getAll"
>;

/** The items without repeats of an ID; the first of each ID stays. */
export function uniqueById<Item extends { id: string }>(items: Item[]): Item[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

// Map.groupBy isn't available on the Console's Safari 16.4 / Chrome 111 baseline.
export function groupById<Item>(items: readonly Item[], key: (item: Item) => string) {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const id = key(item);
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

function usePage<Operation extends PagedOperation>(
  operation: Operation, projectId: string, offset: number,
  previous?: { isEnabled: boolean; data?: readonly unknown[] },
) {
  return useConsoleQuery(operation, { offset } as ConsoleRequest<Operation>, projectId, {
    enabled: !previous || (previous.isEnabled && previous.data?.length === pageSize),
  });
}

/**
 * The newest five pages. Keep the ordinary Console keys shared with single
 * reads. A short page also excludes cached pages from a previously longer list.
 */
export function useWindowPages<Operation extends PagedOperation>(operation: Operation, projectId: string) {
  type Row = ConsoleResponse<Operation>[number];
  const first = usePage(operation, projectId, 0);
  const second = usePage(operation, projectId, pageSize, first);
  const third = usePage(operation, projectId, 2 * pageSize, second);
  const fourth = usePage(operation, projectId, 3 * pageSize, third);
  const fifth = usePage(operation, projectId, 4 * pageSize, fourth);
  const pages = [first, second, third, fourth, fifth].filter(page => page.isEnabled);
  const [a, b, c, d, e] = pages.map(page => page.data);
  // A stable identity preserves selection and expanded rows in the grid.
  const rows = useMemo(() => {
    const items: Row[] = [];
    for (const page of [a, b, c, d, e]) if (page) items.push(...page);
    return items;
  }, [a, b, c, d, e]);
  const last = pages.at(-1)?.data;
  return {
    rows,
    complete: last !== undefined && last.length < pageSize,
    isLoading: pages.some(page => page.isPending),
    error: pages.find(page => page.error)?.error ?? null,
  };
}

// A new record can shift offsets. Customer ledgers keep the first occurrence;
// the Rewards grid resolves overlaps by last occurrence when building its maps.
function usePages<Operation extends PagedOperation>(operation: Operation, projectId: string) {
  const window = useWindowPages(operation, projectId);
  return { ...window, rows: uniqueById(window.rows) };
}

/**
 * The Customers overview and profile join this newest window on the client.
 */
export const useCustomerDirectory = (projectId: string) =>
  usePages("participants.getAll", projectId);

/** The newest rewards of the Project, up to five pages. */
export const useRewardWindow = (projectId: string) =>
  usePages("rewards.getAll", projectId);

/**
 * The search of the Customers list when it was last shown, so the "back to
 * Customers" link of a profile keeps the filters.
 */
export const lastCustomersSearch: { current: CustomersSearch } = {
  current: {},
};

/** The participants of one `events.purchaseTotals` request. */
const totalsBatch = 100;
const combineTotals = (
  results: UseQueryResult<PurchaseTotals[]>[],
): {
  totals: Map<string, PurchaseTotals>;
  isLoading: boolean;
  error: Error | null;
} => ({
  totals: new Map(
    results
      .flatMap((result) => result.data ?? [])
      .map((t) => [t.participantId, t]),
  ),
  isLoading: results.some((result) => result.isPending),
  error: results.find((result) => result.error)?.error ?? null,
});

/**
 * Core's purchase totals of the participants (`events.purchaseTotals`): all
 * their purchases and those of their referees, not a window of them. The
 * IDs go in batches of 100.
 */
export function usePurchaseTotals(projectId: string, participantIds: string[]) {
  const workspaceId = useUrlWorkspaceId();
  // In the given order: a list that grows by pages changes only its last batch.
  const ids = [...new Set(participantIds)];
  const batches = Array.from(
    { length: Math.ceil(ids.length / totalsBatch) },
    (_, index) => ids.slice(index * totalsBatch, (index + 1) * totalsBatch),
  );
  return useQueries({
    queries: batches.map((batch) =>
      consoleQuery(
        workspaceId,
        "events.purchaseTotals",
        { participantIds: batch },
        projectId,
      ),
    ),
    combine: combineTotals,
  });
}

/** The money of purchase totals. */
export const totalsMoney = (paid: PurchaseTotals["paid"]): Money[] =>
  paid.map((total) => ({
    amount: total.amountMinor,
    currency: total.currency,
    exponent: total.currencyExponent,
  }));

/**
 * The referrals, rewards, purchase totals, and Programs of the customer
 * rows. Referrals and rewards are newest windows of five pages; `complete`
 * says which windows hold everything, so a total is shown as exact or as
 * partial. The purchase totals of the listed customers come from core.
 */
export function useCustomerLedger(projectId: string, customerIds: string[]) {
  const referrals = usePages("referrals.getAll", projectId);
  const rewards = useRewardWindow(projectId);
  const totals = usePurchaseTotals(projectId, customerIds);
  const programs = useConsoleQuery("program.getAll", {}, projectId);
  // A new batch of totals does not hide the rows of the loaded ones.
  const parts = [
    referrals,
    rewards,
    { ...totals, isLoading: totals.isLoading && totals.totals.size === 0 },
  ];
  return {
    referrals: referrals.rows,
    rewards: rewards.rows,
    totals: totals.totals,
    programs: programs.data ?? [],
    complete: {
      referrals: referrals.complete,
      rewards: rewards.complete,
    },
    isLoading: parts.some((part) => part.isLoading) || programs.isPending,
    error: parts.find((part) => part.error)?.error ?? programs.error ?? null,
  };
}

type CustomerLedger = ReturnType<typeof useCustomerLedger>;

/**
 * One row of the Customers list. Referral and purchase totals are core's;
 * Programs, the referrer, and rewards are from the loaded windows.
 */
export interface CustomerRow {
  customer: Customer;
  /** Programs seen in the customer's referrals and rewards, first seen first. */
  programs: Program[];
  /** Referrals that name the customer as the referrer. */
  referred: number;
  /** Of those, the referred customers with a purchase. */
  referredPaid: number;
  /**
   * The referrer, when a loaded referral names the customer as the referee;
   * `undefined` when the customer is a referee but that referral is not
   * loaded.
   */
  referredBy:
    | { id: string; customer: Customer | undefined; programId: string }
    | null
    | undefined;
  /** Paid by the customer: their own purchases. */
  revenue: Money[];
  purchases: number;
  /** Net earned by the customer, voids excluded. */
  rewards: Money[];
  rewardCount: number;
  /** Earned in a loyalty Program. */
  member: boolean;
}

/** The net money of rewards that are not voided and have an amount. */
export const rewardMoney = (rewards: Reward[]): Money[] =>
  rewards.flatMap((reward) =>
    reward.void === null &&
    reward.netAmountMinor !== null &&
    reward.currency !== null
      ? [
          {
            amount: reward.netAmountMinor,
            currency: reward.currency,
            exponent: reward.currencyExponent ?? 2,
          },
        ]
      : [],
  );

/**
 * A sort key for money totals: the total in `currency`, which should be
 * the main currency of the whole list being sorted
 * (`mainCurrencyTotal(all)?.currency`), so ¥10,000 never outranks $500.
 * Amounts of other currencies do not count. Without `currency`, the item's
 * own main currency counts, which ranks correctly only within one currency.
 */
export const moneyRank = (
  money: Money[],
  currency = mainCurrencyTotal(money)?.currency,
): number =>
  money
    .filter((item) => item.currency === currency)
    .reduce((sum, item) => sum + Number(item.amount) / 10 ** item.exponent, 0);

/** The Customers list rows: the directory joined with the ledger. */
export function customerRows(
  customers: Customer[],
  ledger: Pick<CustomerLedger, "referrals" | "rewards" | "totals" | "programs">,
): CustomerRow[] {
  const people = new Map(customers.map((customer) => [customer.id, customer]));
  const programs = new Map(
    ledger.programs.map((program) => [program.id, program]),
  );
  const made = groupById(ledger.referrals, (r) => r.referrerParticipantId);
  const referredIn = new Map<string, Referral>(
    ledger.referrals.map((r) => [r.refereeParticipantId, r]),
  );
  const earned = groupById(ledger.rewards, (r) => r.beneficiaryParticipantId);

  return customers.map((customer) => {
    const referrals = made.get(customer.id) ?? [];
    const referral = referredIn.get(customer.id);
    const rewards = earned.get(customer.id) ?? [];
    const totals = ledger.totals.get(customer.id);
    const programIds = new Set([
      ...referrals.map((r) => r.programId),
      ...(referral ? [referral.programId] : []),
      ...rewards.map((r) => r.programId),
    ]);
    return {
      customer,
      programs: [...programIds].flatMap((id) => programs.get(id) ?? []),
      referred: totals?.referralCount ?? referrals.length,
      referredPaid: totals?.paidReferralCount ?? 0,
      referredBy: referral
        ? {
            id: referral.referrerParticipantId,
            customer: people.get(referral.referrerParticipantId),
            programId: referral.programId,
          }
        : customer.isReferee
          ? undefined
          : null,
      revenue: totalsMoney(totals?.paid ?? []),
      purchases: totals?.purchaseCount ?? 0,
      rewards: rewardMoney(rewards),
      rewardCount: rewards.filter((r) => r.void === null).length,
      member: rewards.some((r) => r.beneficiaryRole === "subject"),
    };
  });
}
