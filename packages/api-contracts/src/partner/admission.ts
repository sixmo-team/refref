import { z } from "zod";
import { type AppsV1Contract, consoleDateSchema, id, noInput, text } from "../apps/v1/common";
import { portalTermsSnapshot } from "./portal";

const program = z.object({
  programId: id, name: text, status: text, mode: z.enum(["classic", "frozen", "offer"]),
  version: z.int().positive(), enabled: z.boolean(),
  startDate: consoleDateSchema.nullable(), endDate: consoleDateSchema.nullable(),
});
const settings = program.extend({
  fingerprint: text, economics: portalTermsSnapshot.shape.economics.nullable(),
  effectiveRules: portalTermsSnapshot.shape.effectiveRules,
  termsId: id.nullable(), current: z.boolean(), body: text.nullable(), publishedAt: consoleDateSchema.nullable(),
});
const proof = {
  ownerUserId: id, externalOwnershipVerified: z.literal(true), evidence: z.string().trim().min(1).max(500),
};
const codeState = { codeId: id, isActive: z.boolean() };
export const partnerAdminContracts = {
  "partner.list": { request: noInput, response: z.array(program.extend({ referralCount: z.int().nonnegative() })) },
  "partner.settings": { request: z.strictObject({ programId: id }), response: settings },
  "partner.publish": {
    request: z.strictObject({
      programId: id, termsFingerprint: z.string().regex(/^[a-f0-9]{64}$/), expectedTermsId: id.nullable(),
      confirmReviewedRules: z.literal(true), body: z.string().trim().min(200).max(30000),
    }),
    response: z.object({ termsId: id }),
  },
  "partner.selfService": {
    request: z.strictObject({ programId: id, enabled: z.boolean() }),
    response: z.object({ enabled: z.boolean() }),
  },
  "partner.verifyOwnership": {
    request: z.strictObject({ ...proof, participantId: id }),
    response: z.object({ participantId: id, verified: z.literal(true) }),
  },
  "partner.enrollReferrer": {
    request: z.strictObject({ ...proof, programId: id }),
    response: z.object({ participantId: id, codeId: id, code: text, isActive: z.boolean() }),
  },
  "partner.setCodeActive": { request: z.strictObject(codeState), response: z.object(codeState) },
} satisfies Record<string, AppsV1Contract>;
