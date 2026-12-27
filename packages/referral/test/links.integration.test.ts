import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import {
  createWorkspaceProject,
  migratedDatabase,
} from "../../coredb/test/tenant-world.js";
import { createTouch } from "../src/capture.js";
import { getProject, updateProject } from "../src/console.js";
import { arrivalDestination, rejectedLanding } from "../src/link-destinations.js";
import { listLinks, updateLink } from "../src/links.js";
import { patchManagedProgram } from "../src/management.js";
import { lockProgramParticipant } from "../src/participants.js";
import { partnerLanding } from "../src/partner/links.js";
import { createReferralLinkForCode, participantRefCode } from "../src/programs.js";
import type { Principal, ReferralError } from "../src/service.js";
import { hold, lockWaiters, waitingFor } from "./helpers.js";

// Vanity links, their destinations, and their clicks. The fixture inserts
// the referrer rows directly.

let cluster: Awaited<ReturnType<typeof startPostgres>> | undefined;
let client: ReturnType<Awaited<ReturnType<typeof startPostgres>>["connect"]>;
let db: DBType;
let sequence = 0;

beforeAll(async () => {
  cluster = await startPostgres();
  client = await migratedDatabase(cluster, "links");
  db = drizzle(client, { schema });
}, 60_000);
afterAll(async () => {
  await cluster?.close();
});

const run = <A>(operation: Effect.Effect<A, ReferralError, Database>) =>
  Effect.runPromise(operation.pipe(Effect.provideService(Database, db)));
const failure = <A>(operation: Effect.Effect<A, ReferralError, Database>) =>
  Effect.runPromise(
    operation.pipe(Effect.flip, Effect.provideService(Database, db)),
  );

/** A referrer of the Project, enrolled in `programId`, with its code. */
async function referrerIn(projectId: string, programId: string, key: string) {
  const [participant] = await db
    .insert(schema.participant)
    .values({
      projectId,
      kind: "individual",
      externalId: key,
      provenance: { principal: "system:seed", operation: "links-test" },
    })
    .returning({ id: schema.participant.id });
  if (!participant) throw new Error("Missing fixture participant");
  await db.insert(schema.programEnrollment).values({
    projectId,
    participantId: participant.id,
    programId,
    startsAt: new Date(Date.now() - 60_000),
  });
  const [code] = await db
    .insert(schema.referralCode)
    .values({
      projectId,
      code: `${key}-code`,
      participantId: participant.id,
      programId,
      programKind: "referral",
    })
    .returning();
  if (!code) throw new Error("Missing fixture code");
  return { code, participantId: participant.id };
}

/** A tenant with one referrer in its Program. */
async function fixture() {
  const key = `links-${++sequence}`;
  const tenant = await createWorkspaceProject(client, key, `${key}-secret`);
  const operator: Principal = {
    workspaceId: tenant.workspaceId,
    kind: "user",
    id: `${key}-operator`,
  };
  const website = `https://${key}.example.test`;
  const referrer = await referrerIn(
    tenant.projectId,
    tenant.programId,
    `${key}-a`,
  );
  return { ...tenant, key, operator, website, referrer };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A vanity link of a code, made in the Console. */
const createLink = (
  f: Fixture,
  refCodeId: string,
  slug: string,
  projectId = f.projectId,
) => run(createReferralLinkForCode(f.operator, { projectId, refCodeId, slug }));

/** An accepted arrival through the code, or through one of its links. */
const arrive = (f: Fixture, referralLinkId?: string) =>
  run(
    createTouch(
      { workspaceId: f.workspaceId, kind: "system", id: "redirect" },
      {
        projectId: f.projectId,
        refCode: f.referrer.code.code,
        ...(referralLinkId ? { referralLinkId } : {}),
      },
    ),
  );

describe("Console links", () => {
  it("lists the links of the Project with clicks, and edits one", async () => {
    const f = await fixture();
    const link = await createLink(f, f.referrer.code.id, "share-link");
    await arrive(f, link.reflinkId);
    const [row] = await run(listLinks(f.operator, { projectId: f.projectId }));
    expect(row).toMatchObject({
      id: link.reflinkId,
      slug: "share-link",
      refCode: f.referrer.code.code,
      programId: f.programId,
      participantId: f.referrer.participantId,
      clicks: 1,
    });
    expect(
      await run(
        updateLink(f.operator, {
          projectId: f.projectId,
          linkId: link.reflinkId,
          destinationUrl: `${f.website}/welcome`,
        }),
      ),
    ).toMatchObject({ destinationUrl: `${f.website}/welcome`, clicks: 1 });
    expect(
      await failure(
        updateLink(f.operator, {
          projectId: f.projectId,
          linkId: link.reflinkId,
          destinationUrl: "https://evil.example.test/",
        }),
      ),
    ).toMatchObject({ code: "invalid" });
  });

  it("makes a taken slug a conflict, also on an edit", async () => {
    const f = await fixture();
    const other = await referrerIn(f.projectId, f.programId, `${f.key}-b`);
    await createLink(f, other.code.id, "taken");
    expect(
      await failure(
        createReferralLinkForCode(f.operator, {
          projectId: f.projectId,
          refCodeId: f.referrer.code.id,
          slug: "taken",
        }),
      ),
    ).toMatchObject({ code: "conflict" });
    const mine = await createLink(f, f.referrer.code.id, "mine");
    expect(
      await failure(
        updateLink(f.operator, {
          projectId: f.projectId,
          linkId: mine.reflinkId,
          slug: "taken",
        }),
      ),
    ).toMatchObject({ code: "conflict", details: [{ path: "slug" }] });
  });

  it("checks the destination of a new Console link", async () => {
    const f = await fixture();
    expect(
      await run(
        createReferralLinkForCode(f.operator, {
          projectId: f.projectId,
          refCodeId: f.referrer.code.id,
          slug: "with-page",
          destinationUrl: `${f.website}/p`,
        }),
      ),
    ).toMatchObject({ slug: "with-page", destinationUrl: `${f.website}/p` });
    expect(
      await failure(
        createReferralLinkForCode(f.operator, {
          projectId: f.projectId,
          refCodeId: f.referrer.code.id,
          slug: "bad-page",
          destinationUrl: "https://evil.example.test/",
        }),
      ),
    ).toMatchObject({ code: "invalid" });
  });

  it("finds no link of another Workspace's Project", async () => {
    const f = await fixture();
    const g = await fixture();
    const link = await run(
      createReferralLinkForCode(g.operator, {
        projectId: g.projectId,
        refCodeId: g.referrer.code.id,
        slug: "other-tenant",
      }),
    );
    expect(
      await failure(
        updateLink(f.operator, {
          projectId: g.projectId,
          linkId: link.reflinkId,
          slug: "hijack",
        }),
      ),
    ).toMatchObject({ code: "not_found" });
    expect(
      await failure(
        updateLink(f.operator, {
          projectId: f.projectId,
          linkId: link.reflinkId,
          slug: "hijack",
        }),
      ),
    ).toMatchObject({ code: "not_found" });
    expect(
      await run(listLinks(f.operator, { projectId: f.projectId })),
    ).toEqual([]);
  });
});

describe("Снять URL", () => {
  const landing = "https://campaign.example.test/offer";
  const clear = (f: Fixture) => updateProject(f.operator, { projectId: f.projectId, url: null });
  const result = (operation: Effect.Effect<unknown, ReferralError, Database>) =>
    run(operation.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "ok" })));
  const read = (f: Fixture) => run(getProject(f.operator, { projectId: f.projectId }));
  const setLanding = (f: Fixture, url: string) =>
    client`UPDATE program SET config = jsonb_set(config, '{brandConfig,landingPageUrl}', to_jsonb(${url}::text))
      WHERE project_id = ${f.projectId} AND id = ${f.programId}`;

  it("protects the code fallback and the old destination until each has a replacement", async () => {
    const f = await fixture();
    const { operator, projectId, programId, website } = f;
    await client`UPDATE program SET config = config #- '{brandConfig,landingPageUrl}' WHERE id = ${programId}`;
    expect(await failure(clear(f))).toMatchObject({
      code: "conflict", details: [{ path: "url", message: expect.stringContaining(programId) }],
    });
    expect(await rejectedLanding(db, projectId, programId)).toBeNull();
    await setLanding(f, landing);
    const link = await run(createReferralLinkForCode(operator, {
      projectId, slug: "old-site", refCodeId: f.referrer.code.id, destinationUrl: `${website}/shop`,
    }));
    expect(await failure(updateProject(operator, { projectId, name: "New name", url: null })))
      .toMatchObject({ code: "conflict", details: [{ path: "url", message: expect.stringContaining("old-site") }] });
    expect(await read(f)).toMatchObject({ name: `Project ${f.key.toUpperCase()}`, url: website });
    await run(updateLink(operator, { projectId, linkId: link.reflinkId, destinationUrl: landing }));
    expect((await run(clear(f))).url).toBeNull();
    expect((await run(getProject(operator, { projectId: f.sandboxProjectId }))).url).toBe(website);
    expect(await arrivalDestination(db, projectId, programId, [`${website}/to`, "https://evil.test"])).toBeNull();
    expect(await arrivalDestination(db, projectId, programId, [`${website}/to`, landing])).toBe(landing);
    expect(await failure(updateLink(operator, {
      projectId, linkId: link.reflinkId, destinationUrl: `${website}/again`,
    }))).toMatchObject({ code: "invalid" });
    expect((await arrive(f, link.reflinkId)).landingPageUrl).toBe(landing);
  });

  it("keeps a landing-origin vanity link and strips stale handoffs on rejected arrivals", async () => {
    const f = await fixture();
    const other = await fixture();
    await setLanding(f, `${f.landingPageUrl}?refref_handoff=old&lang=ru&refref_handoff=older#top`);
    await run(createReferralLinkForCode(f.operator, {
      projectId: f.projectId, refCodeId: f.referrer.code.id, slug: "same-site", destinationUrl: `${f.website}/ok`,
    }));
    await run(clear(f));
    expect(await rejectedLanding(db, f.projectId, f.programId)).toBe(`${f.landingPageUrl}?lang=ru#top`);
    expect(await rejectedLanding(db, other.projectId, f.programId)).toBeNull();
    await setLanding(f, `${f.landingPageUrl}#/app?refref_handoff=old`);
    expect(await rejectedLanding(db, f.projectId, f.programId)).toBe(f.landingPageUrl);
    for (const url of ["https://user:pass@shop.test/", "javascript:alert(1)", "not a URL"]) {
      await setLanding(f, url);
      expect(await rejectedLanding(db, f.projectId, f.programId)).toBeNull();
    }
  });

  it("protects active classic codes and vanity origins independently of the native program with the same ID", async () => {
    const f = await fixture();
    const { projectId, programId, website } = f;
    const codeId = "classic-removal";
    await db.insert(p.projectPolicy).values({ projectId, ingress: "partner", customerKind: "individual" });
    await db.insert(p.program).values({
      id: programId, projectId, name: "Classic", mode: "classic", status: "active",
      templateId: "single-sided", config: { brandConfig: { landingPageUrl: `${website}/classic` } },
    });
    await db.insert(p.code).values({
      id: codeId, projectId, programId, code: "c07", participantId: f.referrer.participantId,
    });
    expect(await failure(clear(f))).toMatchObject({
      code: "conflict", details: [{ message: expect.stringContaining(programId) }],
    });
    await db.update(p.program).set({ revision: 2, config: { brandConfig: { landingPageUrl: landing } } })
      .where(eq(p.program.id, programId));
    await db.insert(p.link).values({
      id: "classic-vanity", projectId, productSlug: "Old", codeId, slug: "Classic", destination: `${website}/deal`,
    });
    expect(await failure(clear(f))).toMatchObject({
      code: "conflict", details: [{ message: expect.stringContaining("Classic") }],
    });
    await db.update(p.projectPolicy).set({ landingOrigins: [website, "https://campaign.example.test"] })
      .where(eq(p.projectPolicy.projectId, projectId));
    await run(clear(f));
    expect(await partnerLanding(db, "c07")).toBe(`${landing}?refcode=c07`);
    expect(await partnerLanding(db, "Classic", "Old")).toBe(`${website}/deal?refcode=c07`);
  });

  it.each(["create", "edit"])("rechecks a concurrent %s after removal commits", async (action) => {
    const f = await fixture();
    await setLanding(f, landing);
    const { projectId, operator } = f;
    const link = await createLink(f, f.referrer.code.id, "existing");
    const block = hold(db, (tx) => tx.select({ id: schema.project.id }).from(schema.project)
      .where(eq(schema.project.id, projectId)).for("no key update"));
    const pid = await block.pid;
    const remove = run(clear(f));
    const destinationUrl = `${f.website}/race`;
    let write: Promise<string>;
    try {
      await expect.poll(() => waitingFor(db, pid)).toHaveLength(1);
      const operation = action === "create"
        ? createReferralLinkForCode(operator, { projectId, slug: "race", refCodeId: f.referrer.code.id, destinationUrl })
        : updateLink(operator, { projectId, linkId: link.reflinkId, destinationUrl });
      write = result(operation);
      await expect.poll(() => lockWaiters(db)).toBe(2);
    } finally {
      await block.release();
    }
    expect((await remove).url).toBeNull();
    expect(await write).toBe("invalid");
    expect(await run(listLinks(operator, { projectId }))).toMatchObject([
      { slug: "existing", destinationUrl: null },
    ]);
  });

  it.each(["destination", "landing"])("checks a concurrent %s edit committed before removal", async (action) => {
    const f = await fixture();
    const { operator, projectId, programId, workspaceId } = f;
    const destinationUrl = `${f.website}/race`;
    const { reflinkId: linkId } = await run(createReferralLinkForCode(operator, {
      projectId, refCodeId: f.referrer.code.id, slug: "existing",
      destinationUrl: action === "landing" ? destinationUrl : null,
    }));
    if (action === "destination") await setLanding(f, landing);
    const block = hold(db, (tx) => action === "destination"
      ? tx.select({ id: schema.referralLink.id }).from(schema.referralLink)
          .where(eq(schema.referralLink.id, linkId)).for("update")
      : tx.select({ id: schema.program.id }).from(schema.program)
          .where(eq(schema.program.id, programId)).for("update"));
    const pid = await block.pid;
    const edit = action === "destination"
      ? run(updateLink(operator, { projectId, linkId, destinationUrl }))
      : run(patchManagedProgram({ kind: "api_key", environment: "live", workspaceId, id: "manager" }, {
          projectId, programId, config: { brandConfig: { landingPageUrl: landing } },
        }));
    let remove: Promise<string>;
    try {
      await expect.poll(() => waitingFor(db, pid)).toHaveLength(1);
      remove = result(clear(f));
      await expect.poll(() => lockWaiters(db)).toBe(2);
    } finally {
      await block.release();
    }
    await edit;
    expect(await remove).toBe("conflict");
    expect((await read(f)).url).toBe(f.website);
  });

  it("includes a newly issued code after waiting for its transaction", async () => {
    const f = await fixture();
    const { projectId, referrer: { participantId } } = f;
    const programId = `${f.key}-no-landing`;
    await db.insert(schema.program).values({ id: programId, projectId, name: "Code only" });
    const issue = hold(db, async (tx) => {
      await lockProgramParticipant(tx, projectId, participantId);
      await participantRefCode(tx, projectId, participantId, programId);
    });
    const pid = await issue.pid;
    const remove = result(clear(f));
    try {
      await expect.poll(() => waitingFor(db, pid)).toHaveLength(1);
    } finally {
      await issue.release();
    }
    expect(await remove).toBe("conflict");
    expect((await read(f)).url).toBe(f.website);
  });

  it("does not mistake another project's destinations for dependencies", async () => {
    const f = await fixture();
    await setLanding(f, landing);
    await run(createReferralLinkForCode(f.operator, {
      projectId: f.projectId, refCodeId: f.referrer.code.id, slug: "protected", destinationUrl: `${f.website}/deal`,
    }));
    expect((await run(updateProject(f.operator, { projectId: f.sandboxProjectId, url: null }))).url).toBeNull();
    expect((await read(f)).url).toBe(f.website);
  });
});

describe("arrivals through links", () => {
  it("refuses a touch that names a link of another code", async () => {
    const f = await fixture();
    const other = await referrerIn(f.projectId, f.programId, `${f.key}-b`);
    const link = await createLink(f, other.code.id, "theirs");
    expect(
      await failure(
        createTouch(
          { workspaceId: f.workspaceId, kind: "system", id: "redirect" },
          {
            projectId: f.projectId,
            refCode: f.referrer.code.code,
            referralLinkId: link.reflinkId,
          },
        ),
      ),
    ).toMatchObject({ code: "invalid" });
  });

  it("chooses the first candidate page of the Project", async () => {
    const f = await fixture();
    const pick = (candidates: (string | null | undefined)[]) =>
      arrivalDestination(db, f.projectId, f.programId, candidates);
    expect(await pick([undefined, null])).toBeNull();
    expect(await pick([`${f.website}/a`, `${f.website}/b`])).toBe(
      `${f.website}/a`,
    );
    expect(await pick(["https://evil.example.test/", `${f.website}/b`])).toBe(
      `${f.website}/b`,
    );
    expect(await pick(["//evil.example.test/"])).toBeNull();
  });
});
