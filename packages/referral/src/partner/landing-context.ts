import { landingContextRequestSchema, landingContextResponseSchema } from "@refref/api-contracts/v1";
import { partnerSchema as p, schema } from "@refref/coredb";
import type { PartnerKey } from "@refref/types";
import { and, eq, isNull, sql } from "drizzle-orm";
import { publishedProgram } from "./access.js";
import { fail, parse, transaction } from "../service.js";
import { verifiedLandingPage } from "./landing.js";

import { partnerKeyMember } from "./scope.js";

export function landingContext({ id, issuedBy, grant }: PartnerKey, raw: unknown) {
  const { projectId, workspaceId, environment } = grant;
  return transaction({ kind: "api_key", id, workspaceId, environment, projectIds: [projectId] }, projectId, async tx => {
    const { programId, code } = parse(landingContextRequestSchema, raw);
    if (grant.actions.length !== 1 || grant.actions[0] !== "landing:read" || grant.programId !== programId ||
      !await partnerKeyMember(tx, issuedBy, grant)) fail("forbidden", "Context not available.");
    if (!await publishedProgram(tx, projectId, programId)) fail("forbidden", "Context not available.");
    const { code: c, program: g, landingGrant: d, projectPolicy: policy } = p;
    const party = schema.participant;
    // Select only the fields this recipient can receive. Key rotation requires
    // a new disclosure decision. A commission acceptance is never consent here.
    const [row] = await tx.select({ participantId: c.participantId, origin: d.destinationOrigin,
      website: schema.project.url, allowed: policy.landingOrigins,
      destination: sql<string | null>`${g.config}#>>'{brandConfig,landingPageUrl}'`,
      name: sql<string | null>`CASE WHEN ${d.displayName} THEN ${party.name} END`,
      email: sql<string | null>`CASE WHEN ${d.emailProofRef} IS NOT NULL THEN ${party.email} END`,
    }).from(d).innerJoin(c, and(eq(c.projectId, d.projectId), eq(c.programId, d.programId), eq(c.participantId, d.participantId)))
      .innerJoin(g, and(eq(g.projectId, c.projectId), eq(g.id, c.programId)))
      .innerJoin(schema.project, eq(schema.project.id, c.projectId))
      .innerJoin(party, and(eq(party.projectId, c.projectId), eq(party.id, c.participantId)))
      .innerJoin(policy, eq(policy.projectId, c.projectId))
      .where(and(eq(d.projectId, projectId), eq(d.programId, programId), eq(d.recipient, id), isNull(d.revokedAt),
        sql`${d.validUntil}>clock_timestamp()`, eq(c.code, code), eq(c.isActive, true)));
    if (!row || verifiedLandingPage(row.destination,
      row.website ? [row.website, ...row.allowed] : row.allowed)?.origin !== row.origin)
      fail("forbidden", "Context not available.");
    return landingContextResponseSchema.parse({ participantId: row.participantId, displayName: row.name ?? undefined,
      email: row.email ?? undefined });
  });
}
