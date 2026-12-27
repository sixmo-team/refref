import { projectEnvironments, referralCurrencySchema } from "@refref/types";
import { z } from "zod";
import { aggregateInteger as minor } from "../apps/v1/analytics";
import {
  type AppsV1Contract, consoleDateSchema as date, count, id, noInput, text,
} from "../apps/v1/common";
import { buyerDiscountSpecSchema, frozenCommissionSchema, inputRefcodeSchema } from "./checkout";
import { partnerOfferConsent } from "./offer";
import { ownerPayoutContracts } from "./payout-views";

const code = z.object({ codeId: id, code: text, programId: id, isActive: z.boolean() });
const program = { programId: id, programName: text };
const publication = { termsId: id, publishedAt: date, version: z.int().positive() };
// Stored reviews and legacy rule config can contain private extensions. Only
// calculation inputs, not arbitrary JSON or reviewer details, leave the service.
export const portalLegacyEconomics = z.object({
  calculationVersion: z.int().optional(), currency: text.optional(), basis: text.nullable().optional(),
  firstPaidOnly: z.boolean().optional(), buyerDiscount: buyerDiscountSpecSchema.optional(),
  validityDays: z.int().positive().nullable().optional(),
  commission: frozenCommissionSchema.optional(),
  // An invalid offer must not be accepted as a partial legacy snapshot.
  usage: z.never().optional(), accessGrant: z.never().optional(), buyerOffer: z.never().optional(),
});
export const portalTermsSnapshot = z.object({
  economics: z.union([partnerOfferConsent, portalLegacyEconomics]),
  effectiveRules: z.array(z.object({
    id, type: text, priority: z.int().nullable(),
    config: z.object({
      amountMinor: z.int().optional(), participantType: text.optional(),
      trigger: z.object({ event: text }).optional(),
      conditions: z.object({ firstPaidOnly: z.boolean() }).optional(),
      reward: z.object({
        type: text, amount: z.number(), unit: text.optional(), currency: text.optional(),
        minPurchaseAmount: z.number().optional(), validityDays: z.int().optional(),
      }).optional(),
    }),
  })),
});
const rules = portalTermsSnapshot.extend({
  ...publication, ...program, projectId: id, body: text, startDate: date.nullable(), endDate: date.nullable(),
});
const participation = { ...program, projectId: id, codes: z.array(code) };
const chooseCode = z.strictObject({ programId: id, code: inputRefcodeSchema });
const metric = z.object({
  mode: z.enum(["frozen", "offer"]), currency: referralCurrencySchema, paidPurchases: count, paidAmountMinor: minor,
  adjustedPaidMinor: minor, netPaidMinor: minor, adjustedMinor: minor, netMinor: minor,
  pendingMinor: minor, approvedMinor: minor, rejectedMinor: minor, disbursedMinor: minor,
});
const statistics = code.extend({ programName: text, metrics: z.array(metric) });
export type CodeMetric = z.output<typeof metric>;
export type CodeStatistics = z.output<typeof statistics>;

export const portalContracts = {
  ...ownerPayoutContracts,
  rules: { request: z.strictObject({ termsId: id }), response: rules },
  memberships: {
    request: noInput,
    response: z.array(z.object({ projectId: id, projectName: text, environment: z.enum(projectEnvironments), verifiedAt: date })),
  },
  summary: {
    request: z.strictObject({ projectId: id }),
    response: z.object({
      projectId: id,
      programs: z.array(z.object({
        ...program, status: text, canActivateCodes: z.boolean(), codes: z.array(code),
        acceptances: z.array(z.object({ ...publication, acceptedAt: date })),
      })),
    }),
  },
  participation: {
    request: z.strictObject({ programId: id }),
    response: z.discriminatedUnion("state", [
      z.object({ ...participation, state: z.literal("joined") }),
      z.object({ ...participation, state: z.literal("join"), rules, suggestedCode: text.nullable() }),
    ]),
  },
  join: { request: chooseCode.extend({ termsId: id, acceptRules: z.literal(true) }), response: code },
  codeAvailability: { request: chooseCode, response: z.object({ code: text, available: z.boolean() }) },
  createCode: { request: chooseCode, response: code },
  setCodeActive: { request: z.strictObject({ projectId: id, codeId: id, isActive: z.boolean() }), response: code },
  codeStats: { request: z.strictObject({ projectId: id, from: date, to: date }), response: z.array(statistics) },
} satisfies Record<string, AppsV1Contract>;

export type PortalOperation = keyof typeof portalContracts;
export type PortalRequest<K extends PortalOperation> = z.output<(typeof portalContracts)[K]["request"]>;
export type PortalResponse<K extends PortalOperation> = z.output<(typeof portalContracts)[K]["response"]>;

const projectPath = "/partner/projects/:projectId";
const programPath = "/partner/programs/:programId";
export const portalRoutes = {
  wallet: { method: "GET", path: `${projectPath}/wallet` },
  commissions: { method: "GET", path: `${projectPath}/commissions` },
  payouts: { method: "GET", path: `${projectPath}/payouts` },
  requestPayout: { method: "POST", path: `${projectPath}/payouts` },
  rules: { method: "GET", path: "/partner/rules/:termsId" },
  memberships: { method: "GET", path: "/partner/memberships" },
  summary: { method: "GET", path: `${projectPath}/summary` },
  participation: { method: "GET", path: `${programPath}/participation` },
  join: { method: "POST", path: `${programPath}/join` },
  codeAvailability: { method: "POST", path: `${programPath}/code-availability` },
  createCode: { method: "POST", path: `${programPath}/codes` },
  setCodeActive: { method: "PATCH", path: `${projectPath}/codes/:codeId` },
  codeStats: { method: "GET", path: `${projectPath}/code-stats` },
} as const satisfies Record<PortalOperation, { method: "GET" | "POST" | "PATCH"; path: string }>;
