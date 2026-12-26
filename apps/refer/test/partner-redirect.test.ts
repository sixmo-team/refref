import { expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";

it("threeOrigins: constraints use Host, not X-Forwarded-Host, and retain the classic IP budget", async () => {
  const env = parseEnv({ DATABASE_URL: "postgres://localhost:1/test", TRUST_PROXY: "true",
    PARTNER_ORIGIN: "https://partner.test:4310", REFERRAL_HOST_URL: "https://native.test:4310" });
  const app = await buildApp({ env });
  try {
    const get = (host: string, path: string) => app.inject({ url: path, headers: {
      host, "x-forwarded-host": "partner.test:4310",
    } });
    for (const host of ["else.test:4310", "partner.test", "native.test:4310"])
      expect((await get(host, "/r/Old/ALIce")).statusCode).toBe(404);
    // Invalid keys are rejected before any project or code lookup.
    const first = await get("partner.test:4310", "/r/ab?to=https://else.test");
    expect(first.statusCode).toBe(404);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.headers["referrer-policy"]).toBe("no-referrer");
    expect(first.headers.location).toBeUndefined();
    for (let i = 1; i < 100; i++) expect((await get("partner.test:4310", "/r/ab")).statusCode).toBe(404);
    const limited = await get("partner.test:4310", "/r/ab");
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  } finally { await app.close(); }
});
