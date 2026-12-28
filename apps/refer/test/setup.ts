import type { DBType } from "@refref/coredb";
import { vi } from "vitest";

/** Only redirect tests need deterministic lookup results. Keep the real pool lifecycle. */
export function stubRedirectLookups(db: DBType) {
  for (const table of ["project", "referralCode", "referralLink", "program", "programEnrollment"] as const) {
    vi.spyOn(db.query[table], "findFirst").mockResolvedValue(undefined);
  }
}
