import assert from "node:assert/strict";
import test from "node:test";
import { changePercent, performanceWindow } from "../packages/referral/src/partner/performance-window.ts";

const now = Date.parse("2024-03-01T00:15:00Z");
test("Последний день: use UTC midnight after the last day, never a partial local day", () => {
  const report = input => performanceWindow(input, now);
  assert.deepEqual(report({ startDate: "2024-02-28", endDate: "2024-02-29" }), {
    start: Date.parse("2024-02-28T00:00:00Z"), end: Date.parse("2024-03-01T00:00:00Z"),
  });
  assert.equal(report({ days: 1 }).start, Date.parse("2024-03-01T00:00:00Z"));
  assert.equal(report({}).start, Date.parse("2024-02-01T00:00:00Z"));
  assert.equal(report({ days: 365 }).start, Date.parse("2023-03-03T00:00:00Z"));
  const pair = { startDate: "2024-02-29", endDate: "2024-02-29" };
  for (const bad of [{ days: 0 }, { days: 366 }, { days: 1.5 }, { ...pair, days: 30 }, { startDate: pair.startDate },
    { endDate: pair.endDate }, { ...pair, startDate: "2024-03-01" }, { ...pair, startDate: "2023-02-29" },
    { ...pair, endDate: "2024-02-31" }, { ...pair, startDate: "2023-03-01" }]) assert.equal(report(bad), null);
});
test("Два масштаба: growth is not clipped to 100 and an absent baseline is not growth", () => {
  assert.equal(changePercent(12, 0), 0);
  assert.equal(changePercent(0, 9), -100);
  assert.equal(changePercent(5, 2), 150);
});
