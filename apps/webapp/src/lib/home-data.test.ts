import { expect, it } from "vitest";
import { summarizeHome } from "./home-data";
import { participantOf } from "./row-fixtures.test-utils";

it("uses the complete program cohort and paid denominator, not the top-eight preview", () => {
  const revenue = [{ amount: 80000n, currency: "USD", exponent: 2 }];
  const summary = summarizeHome(
    [{ id: "a", name: "Friends", signups: 251, paid: 101, known: 222 }],
    Array.from({ length: 51 }, (_, index) => ({
      id: String(index), participant: participantOf(String(index), { name: `Member ${index}` }),
      signups: 1, paid: 1, revenue: index === 0 ? revenue : [],
    })),
    { code: "USD", exponent: 2 },
  );
  expect(summary.funnel).toEqual([
    { programId: "a", name: "Friends", signups: 251, paid: 101, known: 222 },
  ]);
  expect(summary.topReferrers).toHaveLength(8);
  expect(summary.topReferrers[0]).toMatchObject({ name: "Member 0", mainRevenue: 80000, revenue });
});
