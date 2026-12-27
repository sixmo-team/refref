import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { createTouch } from "../src/capture.js";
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
  await db.insert(p.code).values({ id: "old-code", projectId, programId, participantId, code: "abc" });
  for (const [slug, destination] of [["John-Doe", landingPageUrl], ["abc2345678", landingPageUrl],
    ["Alice", host + "/promo?lang=en#offer"],
    ["blocked", host + "/?email=someone"], ["distinct", "https://merchant.test/offer"]] as const)
    await db.insert(p.link).values({ id: slug, projectId, codeId: "old-code", productSlug: "Old", slug, destination });
  const target = host + "/?lang=ru&refcode=abc#top";
  expect(await partnerLanding(db, " AbC ")).toBe(target);
  expect(await partnerLanding(db, "alice", "Old")).toBe(host + "/promo?lang=en&refcode=abc#offer");
  expect(await partnerLanding(db, "JOHN-doe", "Old")).toBe(target);
  expect(await partnerLanding(db, "abc2345678", "Old")).toBe(target);
  expect(await partnerLanding(db, "abc2345678")).toBeUndefined();
  expect(await partnerLanding(db, "john-doe", "old")).toBeUndefined();
  expect(await partnerLanding(db, "blocked", "Old")).toBeNull();
  expect(await partnerLanding(db, "distinct", "Old")).toBeNull();
  await db.update(p.projectPolicy).set({ landingOrigins: ["https://merchant.test"] }).where(eq(p.projectPolicy.projectId, projectId));
  expect(await partnerLanding(db, "distinct", "Old")).toBe("https://merchant.test/offer?refcode=abc");
  await db.update(p.code).set({ isActive: false }).where(eq(p.code.id, "old-code"));
  expect(await partnerLanding(db, "AbC")).toBeNull();
  expect(await partnerLanding(db, "John-Doe", "Old")).toBeNull();
  expect(await db.select().from(schema.touch).where(eq(schema.touch.projectId, projectId))).toEqual([]);
});

it("preserves native /r/alice attribution and distinguishes native code case, independent of partner redirects", async () => {
  const { workspaceId, projectId, programId, landingPageUrl } = await createWorkspaceProject(db.$client, "r");
  const actor = { workspaceId, kind: "system", id: "redirect" } as const;
  const arrive = (refCode: string, referralLinkId?: string) => createTouch(actor, { projectId, refCode, referralLinkId })
    .pipe(Effect.provideService(Database, db));
  for (const code of ["AbC1234567", "abc1234567"]) {
    const participantId = `owner-${code}`;
    await db.insert(schema.participant).values({ id: participantId, projectId, kind: "individual", externalId: participantId,
      provenance: { principal: "system:seed", operation: "links-test" } });
    await db.insert(schema.programEnrollment).values({ projectId, programId, participantId, startsAt: new Date("2024-01-01Z") });
    await db.insert(schema.referralCode).values({ id: code, projectId, programId, participantId, code });
    const touch = await Effect.runPromise(arrive(code));
    expect(touch.landingPageUrl).toBe(landingPageUrl);
    expect(await db.select().from(schema.touch).where(eq(schema.touch.id, touch.touchId)))
      .toMatchObject([{ participantId, refCodeId: code }]);
    expect(await partnerLanding(db, code)).toBeUndefined();
  }
  expect(await Effect.runPromise(Effect.flip(arrive("ABC1234567")))).toMatchObject({ code: "not_found" });
  await db.insert(schema.referralLink).values({ projectId, slug: "alice", refCodeId: "AbC1234567" });
  const [link] = await db.select({ id: schema.referralLink.id, code: schema.referralCode.code }).from(schema.project)
    .innerJoin(schema.referralLink, eq(schema.referralLink.projectId, schema.project.id))
    .innerJoin(schema.referralCode, eq(schema.referralCode.id, schema.referralLink.refCodeId))
    .where(and(eq(schema.project.slug, "r"), eq(schema.referralLink.slug, "alice")));
  const viaVanity = await Effect.runPromise(arrive(link!.code, link!.id));
  expect(await db.select().from(schema.touch).where(eq(schema.touch.id, viaVanity.touchId)))
    .toMatchObject([{ referralLinkId: link!.id, refCodeId: "AbC1234567", participantId: "owner-AbC1234567" }]);
  expect(await partnerLanding(db, "alice")).toBeUndefined();
});
