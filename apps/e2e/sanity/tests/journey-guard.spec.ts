import { expect, test } from "@playwright/test";
import { checkTarget, health, requireJourney, withJourney } from "../fixtures/journey";

test("journeyGuard: refuse foreign targets, stale schema and unavailable services before signup", async () => {
  test.setTimeout(1_200_000);
  await expect(requireJourney("private")).rejects.toThrow();
  await withJourney("private", "core", async stand => {
    const inspect = () => stand.journey("inspect", { view: "guard" });
    const before = await inspect();
    await expect(requireJourney("demo")).rejects.toThrow();
    for (const api of ["https://api.refref.test:4311", "https://other.refref.test:4310"]) {
      expect(() => checkTarget("private", { ...stand, origins: { ...stand.origins, api } }, before)).toThrow();
    }
    for (const change of [
      { database: "postgres://foreign.invalid/production-test" }, { volume: crypto.randomUUID() },
      { migrations: "0".repeat(64) }, { migratorExit: 1 }, { fixtureVerified: false },
      { workerEventId: null }, { workerProcessed: false }, { healthy: false }, { demoRows: 1 },
    ]) expect(() => checkTarget("private", stand, { ...before, ...change })).toThrow();
    // Real Console HTML must not satisfy the JSON health contract, even at 200.
    await expect(health(stand, "api", stand.origins.app + "/")).rejects.toThrow();
    await expect(health(stand, "app", stand.origins.auth + "/")).rejects.toThrow();
    await expect(health(stand, "refer", stand.origins.api + "/health")).rejects.toThrow();
    await expect(health(stand, "api", stand.origins.refer + "/health")).rejects.toThrow();
    await stand.journey("fault", { target: "assets" });
    try {
      await expect(requireJourney("private")).rejects.toThrow();
    } finally { await stand.journey("release", { target: "assets" }); }
    await requireJourney("private");
    const after = await inspect();
    expect(after.users).toBe(before.users);
    expect(after.volume).toBe(before.volume);
    expect(after.foreignDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(after.foreignDigest).toBe(before.foreignDigest);
  });
});
