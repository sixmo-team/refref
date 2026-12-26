import { type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { Effect } from "effect";
import { createPartnerProgram, getPartnerProgram, reviewEconomics, savePartnerProgram } from "../src/index.js";

/** No direct approval inserts: run the same seller actions as the Console. */
export async function createApprovedFixture(db: DBType, workspaceId: string, projectId: string,
  actorId: string, firstPaidOnly = false) {
  const actor = { workspaceId, kind: "user" as const, id: actorId };
  const run = <A, E>(op: Effect.Effect<A, E, Database>) => Effect.runPromise(op.pipe(Effect.provideService(Database, db)));
  const { programId, revision } = await run(createPartnerProgram(actor, { projectId, name: "Readers", templateId: "single-sided" }));
  const scope = { projectId, programId };
  await run(savePartnerProgram(actor, { ...scope, revision, serverTracking: true, firstPaidOnly,
    currency: "USD", basis: "payable_amount", cash: { valueType: "percentage", value: 10, currency: "USD" } }));
  const draft = await run(getPartnerProgram(actor, scope));
  await run(reviewEconomics(actor, { ...scope, revision: draft.revision, version: draft.version,
    termsFingerprint: draft.termsFingerprint, reviewFingerprint: draft.reviewFingerprint, reviewedPeriod: draft.period,
    currency: "USD", basis: "payable_amount", calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true }));
  return programId;
}
