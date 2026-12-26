import { partnerSchema as p, schema, type DBType } from "@refref/coredb";
import { and, eq, sql } from "drizzle-orm";
import { historicalKey, partnerDestination } from "./landing.js";
import { partnerInstalled } from "./scope.js";

/** No match and a disabled link differ for old installations that used
 * /r/health as a probe. Neither is permission to try a native code. */
export async function partnerLanding(db: DBType, codeOrSlug: string, productSlug?: string) {
  const key = historicalKey(codeOrSlug, productSlug !== undefined);
  if (!key || (productSlug !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(productSlug))) return null;
  return db.transaction(async tx => {
    if (!await partnerInstalled(tx)) return undefined;
    const scope = {
      code: p.code.code, active: p.code.isActive,
      website: schema.project.url, origins: p.projectPolicy.landingOrigins,
    };
    const columns = { ...scope, landing: productSlug === undefined
      ? sql<string | null>`${p.program.config} #>> '{brandConfig,landingPageUrl}'`
      : p.link.destination };
    const query = tx.select(columns).from(p.code)
      .innerJoin(p.program, and(eq(p.program.id, p.code.programId), eq(p.program.projectId, p.code.projectId)))
      .innerJoin(p.projectPolicy, eq(p.projectPolicy.projectId, p.code.projectId))
      .innerJoin(schema.project, eq(schema.project.id, p.code.projectId));
    const [match] = productSlug === undefined
      ? await query.where(eq(p.code.code, key))
      : await query.innerJoin(p.link, and(eq(p.link.projectId, p.code.projectId), eq(p.link.codeId, p.code.id)))
          .where(and(eq(p.link.productSlug, productSlug), eq(p.link.normalizedSlug, key)));
    if (!match) return undefined;
    if (!match.active) return null;
    const origins = match.website ? [match.website, ...match.origins] : match.origins;
    return partnerDestination(match.landing, origins, match.code);
  }, { accessMode: "read only" });
}
