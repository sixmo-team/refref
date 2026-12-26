import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createWorkspaceProject, migratedDatabase } from "../../coredb/test/tenant-world.js";
import { partnerLanding } from "../src/partner/links.js";

let close: (() => Promise<void>) | undefined;
let db: DBType;
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partnerlinks"), { schema });
}, 60_000);
afterAll(async () => { await close?.(); });

it("threeOrigins: exact former product, mixed-case vanity, active code, no native touch or destination fallback", async () => {
  const { projectId, programId } = await createWorkspaceProject(db.$client, "oldlinks");
  const host = "https://oldlinks.example.test";
  const landingPageUrl = host + "/?lang=ru#top";
  const participantId = "link-owner";
  await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
  await db.insert(p.program).values({ id: programId, projectId, name: "legacy", templateId: "single-sided",
    mode: "classic", status: "active", config: { brandConfig: { landingPageUrl } } });
  await db.insert(schema.participant).values({ id: participantId, projectId, kind: "individual", externalId: "old-owner",
    provenance: { principal: "system:seed", operation: "tenant-world" } });
  await db.insert(p.code).values({ id: "old-code", projectId, programId, participantId, code: "a12" });
  for (const [slug, destination] of [["John-Doe", landingPageUrl], ["abc2345678", landingPageUrl],
    ["blocked", host + "/?email=someone"], ["distinct", "https://merchant.test/offer"]] as const)
    await db.insert(p.link).values({ id: slug, projectId, codeId: "old-code", productSlug: "Old", slug, destination });
  const target = host + "/?lang=ru&refcode=a12#top";
  expect(await partnerLanding(db, " A12 ")).toBe(target);
  expect(await partnerLanding(db, "JOHN-doe", "Old")).toBe(target);
  expect(await partnerLanding(db, "abc2345678", "Old")).toBe(target);
  expect(await partnerLanding(db, "abc2345678")).toBeUndefined();
  expect(await partnerLanding(db, "john-doe", "old")).toBeUndefined();
  expect(await partnerLanding(db, "blocked", "Old")).toBeNull();
  expect(await partnerLanding(db, "distinct", "Old")).toBeNull();
  await db.update(p.projectPolicy).set({ landingOrigins: ["https://merchant.test"] }).where(eq(p.projectPolicy.projectId, projectId));
  expect(await partnerLanding(db, "distinct", "Old")).toBe("https://merchant.test/offer?refcode=a12");
  await db.update(p.code).set({ isActive: false }).where(eq(p.code.id, "old-code"));
  expect(await partnerLanding(db, "A12")).toBeNull();
  expect(await partnerLanding(db, "John-Doe", "Old")).toBeNull();
  expect(await db.select().from(schema.touch).where(eq(schema.touch.projectId, projectId))).toEqual([]);
});
