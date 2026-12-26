import { partnerInstalled, partnerSchema as p, schema } from "@refref/coredb";
import { allowedDestination, landingPageOf } from "@refref/types";
import { and, eq, exists, gt, isNotNull, sql } from "drizzle-orm";
import { partnerDestination } from "./partner/landing.js";
import { fail, type Transaction } from "./service.js";

type Queryable = Pick<Transaction, "select">;

/**
 * Link and code writers share the Project row after locking the participant.
 * Landing edits and website removal exclude them, but not unrelated FK checks.
 * Read dependencies in a subsequent statement to see a preceding writer's commit.
 */
export async function lockLinkProject(
  tx: Transaction,
  projectId: string,
  strength: "share" | "no key update" = "share",
) {
  const [project] = await tx.select({ url: schema.project.url }).from(schema.project)
    .where(eq(schema.project.id, projectId)).for(strength);
  if (!project) fail("not_found", "Project not found.");
  return project.url;
}

async function programPages(
  tx: Queryable,
  projectId: string,
  programId: string,
) {
  const [row] = await tx
    .select({ url: schema.project.url, config: schema.program.config })
    .from(schema.program)
    .innerJoin(schema.project, eq(schema.project.id, schema.program.projectId))
    .where(
      and(
        eq(schema.program.projectId, projectId),
        eq(schema.program.id, programId),
      ),
    );
  return row;
}

/** Only the scoped website and landing origin may receive the handoff. */
async function destinationOrigins(tx: Queryable, projectId: string, programId: string) {
  const row = await programPages(tx, projectId, programId);
  if (!row) return [];
  return [row.url, landingPageOf(row.config)].filter((page) => typeof page === "string");
}

function safeLanding(config: typeof schema.program.$inferSelect.config) {
  const landing = landingPageOf(config);
  return landing ? allowedDestination(landing, [landing]) : null;
}

/** A rejected click carries no handoff, even one left on a configured URL. */
export async function rejectedLanding(
  tx: Queryable,
  projectId: string,
  programId: string,
): Promise<string | null> {
  const row = await programPages(tx, projectId, programId);
  const landing = row && safeLanding(row.config);
  if (!landing) return null;
  const url = new URL(landing);
  if (url.searchParams.has("refref_handoff")) url.searchParams.delete("refref_handoff");
  if (url.hash && new URLSearchParams(url.hash.slice(1).replaceAll("?", "&")).has("refref_handoff"))
    url.hash = "";
  return url.href;
}

function websiteInUse(message: string): never {
  fail("conflict", "This website is used by referral links or codes. Update their destinations or landing pages first.", [
    { path: "url", message },
  ]);
}

// Check the whole Project, not just the first Console page, with bounded memory.
const batchSize = 128;
async function checkPages<T extends { id: string }>(
  read: (after: string | undefined) => Promise<T[]>,
  check: (row: T) => void,
) {
  let after: string | undefined;
  for (;;) {
    const rows = await read(after);
    for (const row of rows) check(row);
    if (rows.length < batchSize) return;
    after = rows[rows.length - 1]!.id;
  }
}

/** A code with no usable landing needs the website on a rejected arrival.
 * A stored destination may use the website origin even with a valid landing. */
export async function assertWebsiteRemovable(tx: Transaction, projectId: string) {
  const website = await lockLinkProject(tx, projectId, "no key update");
  if (!website) return;
  const { program, referralCode: code, referralLink: link } = schema;
  const programScope = and(eq(code.projectId, program.projectId), eq(code.programId, program.id));
  await checkPages(
    (after) => tx.select({ id: program.id, config: program.config }).from(program)
      .where(and(
        eq(program.projectId, projectId),
        exists(tx.select({ id: code.id }).from(code).where(programScope)),
        after === undefined ? undefined : gt(program.id, after),
      )).orderBy(program.id).limit(batchSize),
    (row) => {
      if (!safeLanding(row.config))
        websiteInUse(`Program ${row.id}: Set a landing page for referral codes.`);
    },
  );
  const landing = sql<string>`${program.config} #>> '{brandConfig,landingPageUrl}'`;
  await checkPages(
    (after) => tx.select({ id: link.id, slug: link.slug, url: link.destinationUrl, landing })
      .from(link)
      .innerJoin(code, and(eq(code.projectId, link.projectId), eq(code.id, link.refCodeId)))
      .innerJoin(program, programScope)
      .where(and(
        eq(link.projectId, projectId), isNotNull(link.destinationUrl),
        after === undefined ? undefined : gt(link.id, after),
      )).orderBy(link.id).limit(batchSize),
    (row) => {
      if (row.url && allowedDestination(row.url, [website]) && !allowedDestination(row.url, [row.landing]))
        websiteInUse(`Link ${row.slug}: Change its destination or the program landing page.`);
    },
  );
  if (!await partnerInstalled(tx)) return;
  const [policy] = await tx.select({ origins: p.projectPolicy.landingOrigins }).from(p.projectPolicy)
    .where(eq(p.projectPolicy.projectId, projectId));
  if (!policy || allowedDestination(website, policy.origins)) return;

  // Classic codes and vanity links use separate pages and never inherit a
  // native landing. Only protect pages the classic redirect currently serves.
  const active = and(eq(p.code.projectId, projectId), eq(p.code.isActive, true));
  await checkPages(
    (after) => tx.selectDistinctOn([p.program.id], {
      id: p.program.id, code: p.code.code,
      landing: sql<string | null>`${p.program.config} #>> '{brandConfig,landingPageUrl}'`,
    }).from(p.program)
      .innerJoin(p.code, and(eq(p.code.projectId, p.program.projectId), eq(p.code.programId, p.program.id)))
      .where(and(active, after === undefined ? undefined : gt(p.program.id, after)))
      .orderBy(p.program.id, p.code.id).limit(batchSize),
    (row) => {
      if (partnerDestination(row.landing, [website], row.code) &&
          !partnerDestination(row.landing, policy.origins, row.code))
        websiteInUse(`Classic program ${row.id}: Review its landing origin.`);
    },
  );
  await checkPages(
    (after) => tx.select({ id: p.link.id, slug: p.link.slug, url: p.link.destination, code: p.code.code })
      .from(p.link)
      .innerJoin(p.code, and(eq(p.code.projectId, p.link.projectId), eq(p.code.id, p.link.codeId)))
      .where(and(active, after === undefined ? undefined : gt(p.link.id, after)))
      .orderBy(p.link.id).limit(batchSize),
    (row) => {
      if (partnerDestination(row.url, [website], row.code) &&
          !partnerDestination(row.url, policy.origins, row.code))
        websiteInUse(`Classic link ${row.slug}: Review its destination origin.`);
    },
  );
}

/**
 * Under lockLinkProject, null or absent stays so; any other value
 * must be a page of the Project (`destinationOrigins`), else `invalid`.
 */
export async function checkedDestination(
  tx: Queryable,
  projectId: string,
  programId: string,
  destinationUrl: string | null | undefined,
) {
  if (destinationUrl === null || destinationUrl === undefined)
    return destinationUrl;
  const allowed = allowedDestination(
    destinationUrl,
    await destinationOrigins(tx, projectId, programId),
  );
  if (!allowed)
    fail(
      "invalid",
      "The destination must be a page of the website or the landing page of the program.",
      [
        {
          path: "destinationUrl",
          message: "Use a page of the website or the landing page.",
        },
      ],
    );
  return allowed;
}

/**
 * The page of an arrival: the first candidate that is a page of the
 * Project, in order (the `to` deep link, then the link destination), or
 * null for the usual landing page. A candidate on another host is ignored,
 * so the redirect service is never an open redirect.
 */
export async function arrivalDestination(
  tx: Queryable,
  projectId: string,
  programId: string,
  candidates: readonly (string | null | undefined)[],
) {
  const present = candidates.filter((value) => typeof value === "string");
  if (present.length === 0) return null;
  const origins = await destinationOrigins(tx, projectId, programId);
  for (const candidate of present) {
    const allowed = allowedDestination(candidate, origins);
    if (allowed) return allowed;
  }
  return null;
}
