import type * as Crypto from "node:crypto";
import type { PortalOperation } from "@refref/api-contracts/apps/v1";
import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { Filter } from "bad-words";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import { createWorkspaceProject, migratedDatabase } from "../../coredb/test/tenant-world.js";
import { requestedCode, suggestCode } from "../src/partner/codes.js";
import { historicalKey } from "../src/partner/landing.js";
import { partnerLanding } from "../src/partner/links.js";
import { joinProgram } from "../src/partner/membership.js";
import { portalOperation } from "../src/partner/portal.js";
import { publishFixture } from "./partner-portal-fixture.js";

// Control only the entropy. Draws, dictionary checks, occupancy and commits are real.
const entropy = vi.hoisted(() => [] as number[]);
vi.mock("node:crypto", async importOriginal => {
  const crypto = await importOriginal<typeof Crypto>();
  return { ...crypto, randomInt: (max: number) => entropy.shift() ?? crypto.randomInt(max) };
});
afterEach(() => { entropy.length = 0; });
function supply(text: string) {
  for (const c of text) entropy.push("23456789abcdefghjkmnpqrstuvwxyz".indexOf(c));
}

let close: (() => Promise<void>) | undefined;
let db: DBType;
beforeAll(async () => {
  const cluster = await startPostgres();
  close = () => cluster.close();
  db = drizzle(await migratedDatabase(cluster, "partner_codes"), { schema });
  await db.insert(schema.user).values(["reader", "publisher"].map(id => ({
    id, name: id, email: id + "@example.test", emailVerified: true,
  })));
});
afterAll(async () => { await close?.(); });

async function portal(key: string) {
  const { projectId, programId, landingPageUrl } = await createWorkspaceProject(db.$client, key);
  const { termsId } = await publishFixture(db, projectId, programId, "publisher");
  await db.update(p.program).set({ revision: 2, config: { selfService: { termsId }, brandConfig: { landingPageUrl } } })
    .where(eq(p.program.id, programId));
  function run<K extends PortalOperation>(operation: K, input: object = {}) {
    return Effect.runPromise(portalOperation("reader", operation, { programId, ...input }).pipe(
      Effect.provideService(Database, db),
      Effect.match({ onSuccess: value => value, onFailure: error => error.code }),
    ));
  }
  const join = (code: string) => run("join", { termsId, acceptRules: true, code });
  async function expectNoEnrollment() {
    expect(await db.select().from(p.code).where(eq(p.code.projectId, projectId))).toEqual([]);
    expect(await db.select().from(p.acceptance).where(eq(p.acceptance.projectId, projectId))).toEqual([]);
    expect(await db.select().from(p.owner).where(eq(p.owner.projectId, projectId))).toEqual([]);
    expect(await db.select().from(schema.participant).where(eq(schema.participant.projectId, projectId))).toEqual([]);
  }
  return { projectId, programId, landingPageUrl, termsId, run, join, expectNoEnrollment };
}

it("exhaustion offers manual input but mandatory allocation rolls back the entire enrollment", async () => {
  const { programId, termsId, run, join, expectNoEnrollment } = await portal("blocked");
  supply("bastard".repeat(5));
  expect(await run("participation")).toMatchObject({ state: "join", rules: { termsId }, codes: [], suggestedCode: null });
  supply("bastard".repeat(5));
  await expect(db.transaction(tx => joinProgram(tx, "reader", programId, termsId))).rejects.toMatchObject({ code: "conflict" });
  expect(await join("")).toBe("invalid");
  await expectNoEnrollment();
  expect(await join("chosen7")).toMatchObject({ code: "chosen7", isActive: true });
});

it("offers a free seven-character key after filtered draws and keeps it through ownership and redirect", async () => {
  const { projectId, landingPageUrl, run, join } = await portal("suggestion");
  supply("bastard".repeat(4) + "abc2345");
  const offer = await run("participation");
  if (typeof offer === "string" || offer.state !== "join" || !offer.suggestedCode) throw new Error("Missing suggestion");
  const code = offer.suggestedCode;
  expect(code).toBe("abc2345");
  expect(await join(code)).toMatchObject({ code, isActive: true });
  expect(await db.select({ code: p.code.code, userId: p.owner.userId }).from(p.code)
    .innerJoin(p.owner, eq(p.owner.participantId, p.code.participantId)).where(eq(p.code.projectId, projectId)))
    .toEqual([{ code: "abc2345", userId: "reader" }]);
  expect(await partnerLanding(db, " ABC2345 ")).toBe(landingPageUrl + "?refcode=abc2345");
});

it.each([
  ["minimum", "abc", "abc"], ["mixed", "ANNA10", "anna10"],
  ["maximum", "a".repeat(32), "a".repeat(32)], ["padded", "  ANNATELEGRAM  ", "annatelegram"],
])("stores the same %s key advertised by availability", async (key, code, canonical) => {
  const { run, join, landingPageUrl } = await portal(key);
  expect(await run("codeAvailability", { code })).toEqual({ code: canonical, available: true });
  const first = await join(code);
  expect(first).toMatchObject({ code: canonical, isActive: true });
  expect(await run("createCode", { code })).toEqual(first);
  expect(await run("codeAvailability", { code })).toEqual({ code: canonical, available: false });
  expect(await partnerLanding(db, code)).toBe(landingPageUrl + "?refcode=" + canonical);
});

it("rejects unsafe choices consistently without substituting a generated code", async () => {
  const { run, join, expectNoEnrollment } = await portal("invalid");
  const rejected = ["ab", "a".repeat(33), "john-doe", "anna 10", "анна10", "Kaa", "health", "", "fuck", " ".repeat(62) + "abc"];
  for (const code of rejected) {
    expect(await run("codeAvailability", { code })).toBe("invalid");
    expect(await join(code)).toBe("invalid");
  }
  await expectNoEnrollment();
  const first = await join("manual7");
  expect(first).toMatchObject({ code: "manual7" });
  for (const code of rejected) expect(await run("createCode", { code })).toBe("invalid");
  expect(await run("participation")).toMatchObject({ state: "joined", codes: [first] });
});

// The B/F creation diagnostic belongs to the archive comparison, never to routing.
const filter = new Filter();
const formerVanity = z.string().trim().toLowerCase().min(3, "3–50 characters").max(50, "3–50 characters")
  .regex(/^[a-z0-9-]+$/, "lowercase letters, numbers, and hyphens")
  .refine(text => !filter.isProfane(text), "inappropriate language");

it("reads former vanity spellings by product, including a slug identical to another global key", async () => {
  const { projectId, landingPageUrl, join, run } = await portal("archive");
  expect(await join("abc1234")).toMatchObject({ code: "abc1234" });
  const target = await run("createCode", { code: "linked7" });
  if (typeof target === "string") throw new Error("Missing link target");
  const slugs = ["abc", "john-doe", "test123", "my-referral-code", "a".repeat(50), "user-123-abc", "uppercase",
    "abc-123-xyz", "123456", "abcdef", "a-b-c-1-2-3", "-abc", "abc-", "abc-123", "test-code-123", "test-123", "mycode",
    "my-code", "user-123", "abc1234"];
  const archived = ["a", "ab", "a".repeat(51), "user_123", "abc_123_xyz", "damn"];
  await db.insert(p.link).values([...slugs, ...archived].map(slug => ({
    id: slug, projectId, codeId: target.codeId, productSlug: "Old", slug, destination: landingPageUrl + "/" + slug,
  })));
  const resolve = (text: string) => partnerLanding(db, text, "Old");
  const expected = (slug: string) => landingPageUrl + "/" + slug + "?refcode=linked7";
  for (const raw of [...slugs, "JOHN-DOE", "UPPERCASE", "  john-doe  ", "  ABC-123  ", "\t JOHN-DOE \n", "TEST-CODE-123",
    "John-Doe", "TEST-123", "MyCODE"]) {
    const canonical = formerVanity.parse(raw);
    expect(historicalKey(raw, true)).toBe(canonical);
    expect(await resolve(raw)).toBe(expected(canonical));
  }
  expect(await partnerLanding(db, "  ABC1234  ")).toBe(landingPageUrl + "?refcode=abc1234");
  expect(await partnerLanding(db, "abc1234", "Other")).toBeUndefined();
  for (const raw of ["", "a", "ab", "a".repeat(51)]) {
    expect(formerVanity.safeParse(raw).error?.issues[0]?.message).toContain("3–50");
    expect(await resolve(raw)).toBe(raw ? expected(raw) : null);
  }
  for (const raw of ["john doe", "john@doe", "user_123", "test.code", "code!", "my#code", "test&code", "abc_123_xyz"]) {
    expect(formerVanity.safeParse(raw).error?.issues[0]?.message).toContain("letters, numbers, and hyphens");
    expect(await resolve(raw)).toBe(archived.includes(raw) ? expected(raw) : null);
  }
  expect(formerVanity.safeParse("damn").error?.issues[0]?.message).toContain("inappropriate language");
  expect(await resolve("damn")).toBe(expected("damn"));
});

it("draws the complete unambiguous lowercase alphabet in seven-character groups", () => {
  for (const expected of ["2345678", "9abcdef", "ghjkmnp", "qrstuvw", "xyz2345"]) {
    supply(expected);
    const code = suggestCode();
    expect(code).toBe(expected);
    expect(requestedCode(code)).toBe(expected);
    expect(historicalKey(expected, false)).toBe(expected);
  }
});

it("resolves normalized global spellings and never attributes an empty or malformed key", async () => {
  const { landingPageUrl, join, run } = await portal("keys");
  expect(await join("abc123")).toMatchObject({ code: "abc123" });
  for (const code of ["johndoe", "uppercase", "abc123xyz", "xyz9876", "test123", "testxyz", "xyz5678"])
    expect(await run("createCode", { code })).toMatchObject({ code });
  for (const [raw, key] of [
    ["abc123", "abc123"], ["ABC123", "abc123"], ["  abc123  ", "abc123"], ["\tabc123\t", "abc123"],
    ["\nabc123\n", "abc123"], ["JohnDoe", "johndoe"], ["UPPERCASE", "uppercase"], ["ABC123XYZ", "abc123xyz"],
    ["xyz9876", "xyz9876"], ["test123", "test123"], ["TESTXYZ", "testxyz"], ["\tXYZ5678\n", "xyz5678"],
  ] as const) expect(await partnerLanding(db, raw)).toBe(landingPageUrl + "?refcode=" + key);
  for (const raw of ["", "   ", "abc 123", "abc@123", "abc-123", "john-doe"]) expect(await partnerLanding(db, raw)).toBeNull();
});
