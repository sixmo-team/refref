import { createRequire } from "node:module";
import { schema, type DBType } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startPostgres } from "../../coredb/test/disposable-postgres.js";
import {
  createTenantWorld,
  migratedDatabase,
  tableChecksums,
  tenantWorldStart,
  type TenantWorld,
} from "../../coredb/test/tenant-world.js";
import * as consoleModule from "../src/console.js";
import * as referral from "../src/index.js";
import { lockProgramParticipant } from "../src/participants.js";
import { participantRefCode } from "../src/programs.js";
import { transaction } from "../src/service.js";
import {
  createBenefitRule,
  createReferralCode,
  createReferralCodeForParticipant,
  createReferralLink,
  createReferralLinkForCode,
  createTouch,
  endEnrollment,
  enrollParticipant,
  enrollParticipantById,
  identifyHandle,
  initializeWidget,
  intakeEvent,
  widgetReferrals,
  widgetRewards,
  intakePurchaseAdjustment,
  intakeSubscriptionFact,
  processAdjustmentBatch,
  processAttributionBatch,
  processRewardBatch,
  createCustomUnit,
  createCustomUnitInConsole,
  createWebhookEndpoint,
  fulfillReward,
  fulfillRewardInConsole,
  getPublicReward,
  listCustomUnits,
  listCustomUnitsInConsole,
  listPublicRewards,
  listWebhookEvents,
  listWebhookAttempts,
  listWebhookDeliveries,
  listWebhookEndpoints,
  listPublicWebhookEndpoints,
  subscribeWebhookEndpoint,
  unsubscribeWebhookEndpoint,
  removeCustomUnit,
  removeWebhookEndpoint,
  resendWebhookDelivery,
  revokeReward,
  revokeRewardInConsole,
  rotateProjectSecret,
  rotateWebhookSecret,
  sendWebhookTest,
  updateCustomUnit,
  updateCustomUnitInConsole,
  updateWebhookEndpoint,
  publishAttributionPolicy,
  publishRewardTerms,
  renameBenefitRule,
  submitPaidHistory,
  voidReward,
  voidReferral,
  getDeliverySettings,
  updateDeliverySettings,
  upsertParticipant,
  rekeyParticipant,
  duplicateProgram,
  type Principal,
  type ReferralError,
} from "../src/index.js";
import {
  accepted,
  later,
  processed,
  refundInput,
  seedTenantFacts,
  type TenantProjectFacts,
} from "./tenant-facts.js";

let cluster: Awaited<ReturnType<typeof startPostgres>> | undefined;
let sql: ReturnType<Awaited<ReturnType<typeof startPostgres>>["connect"]>;
let db: DBType;
let world: TenantWorld;
let ids: Record<"p1" | "p2" | "p3", Ids>;

beforeAll(async () => {
  cluster = await startPostgres();
  sql = await migratedDatabase(cluster, "isolation");
  db = drizzle(sql, { schema });
  world = await createTenantWorld(sql);
  ids = await seedTenantFacts(db, world);
}, 60_000);
afterAll(async () => {
  await cluster?.close();
});

function outcome(
  operation: Effect.Effect<unknown, ReferralError, Database>,
  database = db,
) {
  return Effect.runPromise(
    operation.pipe(
      Effect.match({
        onFailure: (error) => ({ ok: false, code: error.code }),
        onSuccess: (value) => ({ ok: true, value }),
      }),
      Effect.provideService(Database, database),
    ),
  );
}
const principal = (
  workspace: "workspaceA" | "workspaceB",
  environment: "live" | "sandbox" = "live",
): Principal => ({
  workspaceId: world[workspace],
  kind: "api_key",
  id: `${workspace}-backend`,
  environment,
});

type Ids = TenantProjectFacts;
type Row = {
  name: string;
  run: (
    principal: Principal,
    input: unknown,
  ) => Effect.Effect<unknown, ReferralError, Database>;
  /** The caller-supplied ID that `input` takes from the other Project. */
  id?: string;
  /** Input scoped to `own`, with the `id` field from `other`. */
  input: (own: Ids, other: Ids) => unknown;
  /** Rejection for another Project's value; a handoff is proof, not a lookup key. */
  code?: ReferralError["code"];
  /** The exported operation that `run` wraps, when it takes more than a principal and input. */
  covers?: unknown;
};

const occurredAt = "2024-02-01T12:00:00.000Z";
/**
 * The world's participants, by the tenant's reference. A reference is not a
 * RefRef ID: each Project resolves it, or creates it, among its own
 * participants, so it has no foreign-ID case.
 */
const referee = (own: Ids) => ({
  kind: "individual" as const,
  externalId: own.refereeExternalId,
});
const referrer = (own: Ids) => ({
  kind: "individual" as const,
  externalId: own.referrerExternalId,
});
const terms = {
  benefitKind: "cash",
  calculation: "fixed",
  fixedAmountMinor: "100",
  currency: "USD",
  currencyExponent: 2,
  changeNote: "Isolation terms",
};
const paidHistory = (own: Ids) => ({
  projectId: own.projectId,
  sourceEvidenceId: "isolation-history",
  participant: referee(own),
  coverage: {
    from: tenantWorldStart.toISOString(),
    through: "2024-01-05T00:00:00.000Z",
    complete: true,
    purchaseKeys: [],
  },
  sourceSnapshot: { source: "isolation" },
});
const refund = (own: Ids) =>
  refundInput(own, {
    externalOperationId: "isolation-refund",
    externalResourceId: own.refundResourceId,
    occurredAt,
    reason: "Isolation refund",
  });

// An intake body names no source namespace, so an intake row
// has no foreign-ID case.
const isolatedTransport = {
  allowPrivateTargets: false,
  allowedOrigins: new Set([
    "https://isolation.example.com",
    "https://scoped.example.test",
    "https://role.example.test",
    "https://p1.example.com",
    "https://p2.example.com",
    "https://p3.example.com",
  ]),
  resolve: vi.fn(async () => ["93.184.216.34"]),
  send: vi.fn(async () => 204),
};
const rows: Row[] = [
  {
    name: "intakeEvent (signup)",
    run: intakeEvent,
    input: (own) => ({
      type: "signup",
      projectId: own.projectId,
      sourceEventId: "signup:isolation",
      participant: referee(own),
      occurredAt,
    }),
  },
  {
    name: "intakeEvent (purchase)",
    run: intakeEvent,
    input: (own) => ({
      type: "purchase",
      projectId: own.projectId,
      participant: referee(own),
      purchase: {
        resourceType: "invoice",
        externalResourceId: "isolation-invoice",
        paidAt: occurredAt,
        currency: "USD",
        currencyExponent: 2,
        paidAmountMinor: "1000",
        taxMinor: "0",
        commissionableAmountMinor: "1000",
      },
    }),
  },
  {
    name: "intakeSubscriptionFact",
    run: intakeSubscriptionFact,
    input: (own) => ({
      projectId: own.projectId,
      kind: "subscription.started",
      commencementPhase: "trial",
      externalSubscriptionId: "isolation-subscription",
      participant: referee(own),
      occurredAt,
    }),
  },
  {
    name: "identifyHandle",
    id: "handle",
    run: identifyHandle,
    input: (own, other) => ({
      projectId: own.projectId,
      handle: other.handleId,
      participant: referee(own),
    }),
  },
  {
    // A reference key is the tenant's value in its own Project.
    name: "identifyHandle (reference)",
    id: "handle",
    run: identifyHandle,
    input: (own, other) => ({
      projectId: own.projectId,
      handle: other.handleId,
      reference: { key: "isolation-reference" },
    }),
  },
  {
    name: "identifyHandle (resolve)",
    run: identifyHandle,
    input: (own) => ({
      projectId: own.projectId,
      reference: { key: "isolation-reference" },
      participant: referee(own),
    }),
  },
  {
    name: "submitPaidHistory",
    run: submitPaidHistory,
    input: paidHistory,
  },
  {
    name: "submitPaidHistory",
    id: "supersedesEvidenceId",
    run: submitPaidHistory,
    input: (own, other) => ({
      ...paidHistory(own),
      supersedesEvidenceId: other.paidHistoryEvidenceId,
    }),
  },
  {
    name: "enrollParticipant",
    id: "programId",
    run: enrollParticipant,
    input: (own, other) => ({
      projectId: own.projectId,
      participant: referrer(own),
      programId: other.programId,
    }),
  },
  {
    name: "enrollParticipantById",
    id: "participantId",
    run: enrollParticipantById,
    input: (own, other) => ({
      projectId: own.projectId,
      participantId: other.referrerParticipantId,
      programId: own.programId,
    }),
  },
  {
    name: "enrollParticipantById",
    id: "programId",
    run: enrollParticipantById,
    input: (own, other) => ({
      projectId: own.projectId,
      participantId: own.refereeParticipantId,
      programId: other.programId,
    }),
  },
  {
    name: "endEnrollment",
    id: "enrollmentId",
    run: endEnrollment,
    input: (own, other) => ({
      projectId: own.projectId,
      enrollmentId: other.enrollmentId,
    }),
  },
  {
    name: "createReferralCode",
    run: createReferralCode,
    input: (own) => ({
      projectId: own.projectId,
      participant: referrer(own),
      programId: own.programId,
    }),
  },
  {
    name: "createReferralCodeForParticipant",
    id: "participantId",
    run: createReferralCodeForParticipant,
    input: (own, other) => ({
      projectId: own.projectId,
      participantId: other.referrerParticipantId,
      programId: own.programId,
    }),
  },
  {
    name: "createReferralLink",
    run: createReferralLink,
    input: (own) => ({
      projectId: own.projectId,
      participant: referrer(own),
      programId: own.programId,
      slug: "isolation-link",
    }),
  },
  {
    name: "createReferralLinkForCode",
    id: "refCodeId",
    run: createReferralLinkForCode,
    input: (own, other) => ({
      projectId: own.projectId,
      refCodeId: other.refCodeId,
      slug: "isolation-link",
    }),
  },
  {
    // Init takes the Program of the Widget JWT by ID.
    name: "initializeWidget",
    id: "programId",
    run: initializeWidget,
    input: (own, other) => ({
      projectId: own.projectId,
      programId: other.programId,
      participant: referrer(own),
    }),
  },
  {
    // The Widget reads take a Program by ID.
    name: "widgetReferrals",
    id: "programId",
    run: widgetReferrals,
    input: (own, other) => ({
      projectId: own.projectId,
      programId: other.programId,
      participant: referrer(own),
    }),
  },
  {
    // The Widget reads take a Program by ID.
    name: "widgetRewards",
    id: "programId",
    run: widgetRewards,
    input: (own, other) => ({
      projectId: own.projectId,
      programId: other.programId,
      participant: referrer(own),
    }),
  },
  {
    name: "rotateProjectSecret",
    run: rotateProjectSecret,
    input: (own) => ({ projectId: own.projectId }),
  },
  {
    name: "publishAttributionPolicy",
    run: publishAttributionPolicy,
    input: (own) => ({
      projectId: own.projectId,
      changeNote: "Isolation policy",
    }),
  },
  {
    name: "createTouch",
    id: "refCode",
    run: createTouch,
    input: (own, other) => ({
      projectId: own.projectId,
      refCode: other.refCode,
    }),
  },
  {
    name: "processAttributionBatch",
    run: processAttributionBatch,
    input: (own) => ({ projectId: own.projectId }),
  },
  {
    name: "processRewardBatch",
    run: processRewardBatch,
    input: (own) => ({ projectId: own.projectId }),
  },
  {
    name: "createBenefitRule",
    id: "programId",
    run: createBenefitRule,
    input: (own, other) => ({
      projectId: own.projectId,
      programId: other.programId,
      eventType: "signup",
      beneficiaryRole: "referrer",
      // A bonus rule, so the own-Project run does not meet the primary slot.
      purpose: "bonus",
      name: "Isolation bonus",
      terms,
    }),
  },
  {
    name: "publishRewardTerms",
    id: "ruleId",
    run: publishRewardTerms,
    input: (own, other) => ({
      projectId: own.projectId,
      ruleId: other.signupRuleId,
      terms,
    }),
  },
  {
    name: "renameBenefitRule",
    id: "ruleId",
    run: renameBenefitRule,
    input: (own, other) => ({
      projectId: own.projectId,
      ruleId: other.signupRuleId,
      name: "Taken",
    }),
  },
  {
    name: "voidReward",
    id: "rewardId",
    run: voidReward,
    input: (own, other) => ({
      projectId: own.projectId,
      rewardId: other.earnedRewardId,
      operationKey: "isolation-void",
      reasonCode: "other",
      reason: "Isolation void",
    }),
  },
  {
    name: "voidReferral",
    id: "referralId",
    run: voidReferral,
    input: (own, other) => ({
      projectId: own.projectId,
      referralId: other.referralId,
      operationKey: "isolation-referral-void",
      reasonCode: "other",
      reason: "Isolation void",
    }),
  },
  {
    name: "intakePurchaseAdjustment",
    run: intakePurchaseAdjustment,
    input: refund,
  },
  {
    name: "intakePurchaseAdjustment",
    id: "reversesExternalOperationId",
    run: intakePurchaseAdjustment,
    input: (own, other) => ({
      ...refund(own),
      externalOperationId: "isolation-restoration",
      kind: "restoration",
      eligibleBaseDeltaMinor: "100",
      reversesExternalOperationId: other.refundOperationId,
    }),
  },
  {
    name: "processAdjustmentBatch",
    run: processAdjustmentBatch,
    input: (own) => ({ projectId: own.projectId }),
  },
  ...[
    ["fulfillReward", fulfillReward],
    ["revokeReward", revokeReward],
    ["fulfillRewardInConsole", fulfillRewardInConsole],
    ["revokeRewardInConsole", revokeRewardInConsole],
    ["getPublicReward", getPublicReward],
  ].map(([name, run]): Row => ({
    name: name as string,
    id: "rewardId",
    run: run as Row["run"],
    input: (own, other) => ({
      projectId: own.projectId,
      rewardId: other.earnedRewardId,
    }),
  })),
  ...[
    ["listPublicRewards", listPublicRewards],
    ["listWebhookEvents", listWebhookEvents],
    ["listPublicWebhookEndpoints", listPublicWebhookEndpoints],
    ["listCustomUnits", listCustomUnits],
    ["listCustomUnitsInConsole", listCustomUnitsInConsole],
    ["listWebhookEndpoints", listWebhookEndpoints],
    ["listWebhookDeliveries", listWebhookDeliveries],
  ].map(([name, run]): Row => ({
    name: name as string,
    run: run as Row["run"],
    input: (own) => ({ projectId: own.projectId }),
  })),
  ...[
    ["createCustomUnit", createCustomUnit],
    ["createCustomUnitInConsole", createCustomUnitInConsole],
  ].map(([name, run]): Row => ({
    name: name as string,
    run: run as Row["run"],
    input: (own) => ({
      projectId: own.projectId,
      key: "isolation_unit",
      name: "Isolation unit",
    }),
  })),
  ...[
    ["updateCustomUnit", updateCustomUnit],
    ["updateCustomUnitInConsole", updateCustomUnitInConsole],
  ].map(([name, run]): Row => ({
    name: name as string,
    run: run as Row["run"],
    input: (own) => ({
      projectId: own.projectId,
      key: own.customUnitKey,
      name: "Taken",
    }),
  })),
  {
    name: "removeCustomUnit",
    run: removeCustomUnit,
    input: (own) => ({ projectId: own.projectId, key: own.customUnitKey }),
  },
  {
    name: "subscribeWebhookEndpoint",
    run: (principal, input) =>
      subscribeWebhookEndpoint(principal, input, isolatedTransport),
    covers: subscribeWebhookEndpoint,
    input: (own) => ({
      projectId: own.projectId,
      url: "https://isolation.example.com/automation",
    }),
  },
  {
    name: "createWebhookEndpoint",
    run: (principal, input) =>
      createWebhookEndpoint(principal, input, isolatedTransport),
    covers: createWebhookEndpoint,
    input: (own) => ({
      projectId: own.projectId,
      url: "https://isolation.example.com/hook",
    }),
  },
  ...[["rotateWebhookSecret", rotateWebhookSecret, {}]].map(
    ([name, run, change]): Row => ({
      name: name as string,
      id: "endpointId",
      run: run as Row["run"],
      input: (own, other) => ({
        projectId: own.projectId,
        endpointId: other.webhookEndpointId,
        ...(change as object),
      }),
    }),
  ),
  {
    name: "updateWebhookEndpoint",
    id: "endpointId",
    run: (principal, input) =>
      updateWebhookEndpoint(principal, input, isolatedTransport),
    covers: updateWebhookEndpoint,
    input: (own, other) => ({
      projectId: own.projectId,
      endpointId: other.webhookEndpointId,
      enabled: false,
    }),
  },
  {
    // A Project that is not the caller's is found before any request is sent.
    name: "sendWebhookTest",
    id: "endpointId",
    run: (principal, input) =>
      sendWebhookTest(principal, input, isolatedTransport),
    covers: sendWebhookTest,
    input: (own, other) => ({
      projectId: own.projectId,
      endpointId: other.webhookEndpointId,
      eventType: "reward.earned",
    }),
  },
  {
    // Another Project's delivery has no attempts here.
    name: "listWebhookAttempts",
    run: listWebhookAttempts,
    input: (own) => ({
      projectId: own.projectId,
      deliveryId: own.webhookDeliveryId,
    }),
  },
  {
    name: "resendWebhookDelivery",
    id: "deliveryId",
    run: resendWebhookDelivery,
    input: (own, other) => ({
      projectId: own.projectId,
      deliveryId: other.webhookDeliveryId,
    }),
  },
  {
    // The participant is named by the tenant's (kind, externalId) in the
    // route's Project, so only the Project can belong to another Workspace.
    name: "upsertParticipant",
    run: upsertParticipant,
    input: (own) => ({
      projectId: own.projectId,
      participant: { kind: "individual", externalId: "isolation-registered" },
      name: "Registered",
    }),
  },
  {
    // After upsertParticipant, whose own-Project run creates the participant.
    name: "rekeyParticipant",
    run: rekeyParticipant,
    input: (own) => ({
      projectId: own.projectId,
      participant: { kind: "individual", externalId: "isolation-registered" },
      newExternalId: "isolation-rekeyed",
    }),
  },
  ...[
    ["getDeliverySettings", getDeliverySettings, {}],
    // The default method, so later Rewards of P1 keep their routing.
    [
      "updateDeliverySettings",
      updateDeliverySettings,
      { creditMethod: "operator" },
    ],
  ].map(([name, run, change]): Row => ({
    name: name as string,
    id: "programId",
    run: run as Row["run"],
    input: (own, other) => ({
      projectId: own.projectId,
      programId: other.programId,
      ...(change as object),
    }),
  })),
  {
    name: "duplicateProgram",
    id: "programId",
    run: duplicateProgram,
    input: (own, other) => ({
      projectId: own.projectId,
      programId: other.programId,
    }),
  },
  {
    name: "unsubscribeWebhookEndpoint",
    id: "endpointId",
    run: unsubscribeWebhookEndpoint,
    input: (own, other) => ({
      projectId: own.projectId,
      endpointId: other.subscribedEndpointId,
    }),
  },
  {
    // Last: the own-Project run removes the endpoint and its deliveries.
    name: "removeWebhookEndpoint",
    id: "endpointId",
    run: removeWebhookEndpoint,
    input: (own, other) => ({
      projectId: own.projectId,
      endpointId: other.webhookEndpointId,
    }),
  },
];

const labelled = rows.map((row) => ({
  ...row,
  label: row.id ? `${row.name} (${row.id})` : row.name,
}));
// Workspace B's principal with Project P1; Workspace B's Project P3
// with P1 IDs; Workspace A's principal scoped to P1 with sibling P2 IDs; and
// Workspace A's Sandbox key with its Live Project P1.
const variants = [
  {
    variant: "another Workspace's Project",
    workspace: "workspaceB",
    own: "p1",
    other: "p1",
    foreignId: false,
  },
  {
    variant: "a Sandbox API key on a Live Project",
    workspace: "workspaceA",
    environment: "sandbox",
    own: "p1",
    other: "p1",
    foreignId: false,
  },
  {
    variant: "Workspace A ID in Workspace B's Project",
    workspace: "workspaceB",
    own: "p3",
    other: "p1",
    foreignId: true,
  },
  {
    variant: "sibling Project ID",
    workspace: "workspaceA",
    own: "p1",
    other: "p2",
    foreignId: true,
  },
] as const;
const cases = labelled.flatMap((row) =>
  variants
    .filter((variant) => !variant.foreignId || row.id)
    .map((variant) => ({
      ...variant,
      row,
      label: `${row.label}: ${variant.variant}`,
      code: variant.foreignId
        ? (row.code ?? "not_found")
        : "environment" in variant
          ? "environment_mismatch"
          : "not_found",
    })),
);

describe("Workspace and Project isolation of shared services", () => {
  it("covers every exported operation that takes caller-supplied IDs", () => {
    // captureHandle takes no principal: the handoff is its credential, and
    // the touch of the handoff names the Project (capture.integration.test.ts
    // refuses forged and foreign handoffs); principalRef only formats a
    // principal; rewardLedger builds a read query that its caller scopes to
    // the authenticated Project; createProject takes no ID and creates the
    // Project in the principal's Workspace (programs.integration.test.ts);
    // environmentMismatch only formats a message. The Console suite
    // (console.integration.test.ts) covers every function of console.ts. The
    // exported input contracts are Zod schemas, not functions.
    const excludedModules: unknown[] = [...Object.values(consoleModule)];
    const operations = Object.values(referral).filter(
      (value) =>
        typeof value === "function" &&
        !excludedModules.includes(value) &&
        value !== referral.ReferralError &&
        value !== referral.captureHandle &&
        value !== referral.principalRef &&
        value !== referral.environmentMismatch &&
        value !== referral.rewardLedger &&
        value !== referral.createProject &&
        // A worker pass over every Project's due deliveries; it takes the
        // database, not a principal (custom-rewards.integration.test.ts).
        value !== referral.processWebhookBatch &&
        value !== referral.webhookTransportFromEnv &&
        // knownFailure maps an error and reads nothing; runTransaction runs
        // the work of its caller, which scopes it.
        value !== referral.knownFailure &&
        value !== referral.runTransaction &&
        // A read in its caller's transaction, in the Project of a verified
        // Widget JWT.
        value !== referral.participantByRef,
    );
    // The management suite covers the management boundary, including the
    // live membership checks. Keep this registry explicit so any further
    // exported operation still requires coverage.
    const management = [
      referral.createManagedProgram,
      referral.updateManagedProgram,
      // catalog.integration.test.ts covers the Projects of keys and the
      // roles of every catalog operation.
      referral.runCatalogOperation,
    ];
    expect(
      new Set([
        ...rows.map((row) => row.covers ?? row.run),
        ...management,
        // Scoped in the caller's transaction; exercised against both
        // catalogs and foreign Project/Workspace IDs below.
        referral.requirePartnerScope,
        // Authorization keys: core/partner-keys and api/partner-access.
        referral.partnerKeyMember,
        referral.canIssuePartnerKey,
        referral.readPartnerProgram,
        // Transaction-level membership and code ownership: partner-membership,
        // partner-portal and the Core portal session tests.
        referral.verifyOwnership,
        referral.joinProgram,
        referral.requireOwner,
        referral.codeStats,
        referral.portalOperation,
        referral.partnerLanding,
        referral.landingContext,
        referral.consoleInvite,
        referral.customersDirectory,
        referral.eventsDirectory,
        referral.partnerActivity,
        referral.rewardsDirectory,
        referral.partnerRewards,
        referral.partnerCustomer,
        referral.partnerEvent,
        referral.partnerReward,
        referral.partnerBreakdown,
        referral.partnerPerformance,
        referral.partnerPayouts,
        // Every administrative operation has a real owner, member, sibling
        // and foreign-workspace case in core/test/isolation.db.test.ts.
        referral.createPartnerProgram,
        referral.getPartnerProgram,
        referral.updatePartnerProgram,
        referral.savePartnerProgram,
        referral.reviewEconomics,
        referral.archivePartnerProgram,
        referral.createPartnerRule,
        referral.updatePartnerRule,
        referral.togglePartnerRule,
        referral.removePartnerRule,
        referral.reorderPartnerRules,
        referral.resolveReferralCode,
        referral.acceptClassic,
        referral.recordMinorPurchase,
        referral.partnerOffer,
        referral.adjustPartnerPurchase,
        referral.decidePartnerCommission,
        referral.disbursePartnerCommission,
        referral.claimPartnerPayout,
        referral.completePartnerPayout,
        referral.rejectPartnerPayout,
        referral.legacyWidget,
        referral.initializeLegacyWidget,
        referral.createPartnerEvent,
        referral.updatePartnerEventStatus,
        referral.partnerCatalog,
        referral.listPartnerPrograms,
        referral.partnerSettings,
        referral.publishPartnerTerms,
        referral.setPartnerSelfService,
        referral.verifyPartnerOwnership,
        referral.enrollPartnerReferrer,
        referral.setPartnerCodeActive,
        // Cross-Project and cross-Workspace checks:
        // recorded-referrals.integration.test.ts.
        referral.recordReferral,
        // The Console link operations, and the page of an arrival, which
        // reads only the code's Project and Program: their cross-Project and
        // cross-Workspace checks are in links.integration.test.ts.
        referral.listLinks,
        referral.updateLink,
        referral.arrivalDestination,
        referral.rejectedLanding,
        // A foreign Event: management.integration.test.ts.
        referral.diagnoseManagedEvent,
        // The Program lifecycle: cross-Project, cross-Workspace, and
        // role refusals in program-lifecycle.integration.test.ts. A row here
        // would end the shared Program of P1 for the rows after it.
        referral.getProgramReadiness,
        referral.publishProgram,
        referral.pauseProgram,
        referral.resumeProgram,
        referral.endProgram,
      ]),
    ).toEqual(new Set(operations));
  });

  it.each(cases)(
    "[%#] rejects $label and writes nothing",
    async ({ row, workspace, own, other, code, ...variant }) => {
      const before = await tableChecksums(sql);
      const environment =
        "environment" in variant ? variant.environment : "live";
      expect(
        await outcome(
          row.run(
            principal(workspace, environment),
            row.input(ids[own], ids[other]),
          ),
        ),
      ).toEqual({ ok: false, code });
      expect(isolatedTransport.resolve).not.toHaveBeenCalled();
      expect(isolatedTransport.send).not.toHaveBeenCalled();
      expect(await tableChecksums(sql)).toEqual(before);
    },
  );

  // Runs after the rejections because some inputs change Project P1. Success,
  // or a later domain refusal, shows that the IDs pass their own Project
  // lookup.
  it.each(labelled)(
    "finds the $label IDs inside their own Project",
    async (row) => {
      const result = await outcome(
        row.run(principal("workspaceA"), row.input(ids.p1, ids.p1)),
      );
      expect(result).not.toEqual({ ok: false, code: "not_found" });
      // A batch records a failed item and continues, so it does not fail.
      expect(result).not.toHaveProperty("value.failures.0");
      if (row.covers === sendWebhookTest) {
        expect(isolatedTransport.resolve).toHaveBeenCalledTimes(1);
        expect(isolatedTransport.send).toHaveBeenCalledTimes(1);
      }
    },
  );
});

describe("financial ingress", () => {
  const purchase = (
    projectId: string,
    externalId: string,
    externalResourceId: string,
  ) => ({
    type: "purchase",
    projectId,
    participant: { kind: "individual", externalId },
    purchase: {
      resourceType: "order",
      externalResourceId,
      paidAt: occurredAt,
      currency: "USD",
      currencyExponent: 2,
      paidAmountMinor: "1000",
      taxMinor: "0",
      commissionableAmountMinor: "1000",
    },
  });

  it("preserves native purchase, history and adjustment intake before and after the extension", async () => {
    const { migrationChains } = createRequire(import.meta.url)(
      "../../coredb/scripts/migrate.mjs",
    ) as { migrationChains: Parameters<typeof migrate>[1][] };
    const [native] = migrationChains;
    if (!native) throw new Error("Missing native migration chain");
    await cluster!.createDatabase("native");
    const client = cluster!.connect("native");
    const database = drizzle(client, { schema });
    await migrate(database, native);
    const { p1 } = await createTenantWorld(client);
    const key = principal("workspaceA");
    const consoleUser = { kind: "user", workspaceId: p1.workspaceId, id: "workspaceA-admin" } as const;
    const project = { projectId: p1.projectId };
    expect(await accepted(database, consoleModule.getProject(consoleUser, project)))
      .toMatchObject({ id: p1.projectId, counterpartId: p1.sandboxProjectId });
    expect(await accepted(database, consoleModule.searchPartnerProject(consoleUser, { ...project, query: p1.refCode })))
      .toMatchObject({ participants: [{ id: p1.referrerParticipantId }] });
    expect(await accepted(database, consoleModule.searchPartnerProject(consoleUser, { ...project, query: "Program" })))
      .toMatchObject({ programs: [{ source: "core", id: p1.programId }] });
    const input = purchase(p1.projectId, p1.refereeExternalId, "first");
    const fact = await accepted(database, intakeEvent(key, input));
    const history = {
      ...paidHistory(ids.p1),
      coverage: {
        from: tenantWorldStart.toISOString(),
        through: occurredAt,
        complete: true,
        purchaseKeys: [{ resourceType: "order", externalResourceId: "first" }],
      },
    };
    const correction = {
      ...refund(ids.p1),
      resourceType: "order",
      externalResourceId: "first",
    };
    const proof = await accepted(database, submitPaidHistory(key, history));
    const debit = await accepted(database, intakePurchaseAdjustment(key, correction));
    expect(debit.purchaseId).not.toBeNull();
    for (const chain of migrationChains.slice(1)) await migrate(database, chain);
    expect(await accepted(database, intakeEvent(key, input))).toEqual(fact);
    expect(await accepted(database, submitPaidHistory(key, history))).toEqual(proof);
    expect(await accepted(database, intakePurchaseAdjustment(key, correction))).toEqual(debit);
    expect(await client`SELECT * FROM partner.resource_owner`).toHaveLength(0);
  });

  it("distinguishes the two catalogs inside the verified project transaction", async () => {
    const client = await migratedDatabase(cluster!, "partnerscope");
    const database = drizzle(client, { schema });
    const { p1, p2 } = await createTenantWorld(client);
    await client`INSERT INTO partner.project_policy (project_id,ingress,customer_kind)
      VALUES ('p1-project','partner','group'), ('p2-project','partner','individual')`;
    await client`INSERT INTO partner.program (id,project_id,template_id,name,mode,status)
      VALUES ('p1-program','p1-project','single-sided','One','frozen','active')`;
    const key = principal("workspaceA");
    const access = (user: Principal, project: string, program: string) =>
      outcome(transaction(user, project, (tx) =>
        referral.requirePartnerScope(tx, project, program)), database);
    expect(await access(key, p1.projectId, p1.programId)).toMatchObject({ ok: true });
    const before = await tableChecksums(client);
    for (const result of [
      await access(key, p2.projectId, p1.programId),
      await access(key, p2.projectId, p2.programId),
      await access(principal("workspaceB"), p1.projectId, p1.programId),
      await access({ ...key, kind: "api_key", environment: "live", projectIds: [p2.projectId] },
        p1.projectId, p1.programId),
    ]) expect(result).toEqual({ ok: false, code: "not_found" });
    expect(await access(principal("workspaceA", "sandbox"), p1.projectId, p1.programId))
      .toEqual({ ok: false, code: "environment_mismatch" });
    expect(await tableChecksums(client)).toEqual(before);
  });

  it("rejects H before creating a source, party, event or adjustment but admits signup", async () => {
    const client = await migratedDatabase(cluster!, "hpolicy");
    const database = drizzle(client, { schema });
    const { p1 } = await createTenantWorld(client);
    const projectId = p1.sandboxProjectId;
    const key = principal("workspaceA", "sandbox");
    await client`INSERT INTO partner.project_policy (project_id,ingress,customer_kind)
      VALUES (${projectId},'partner','group')`;
    const before = await tableChecksums(client);
    for (const operation of [
      intakeEvent(key, purchase(projectId, "unsolicited", "generic")),
      intakePurchaseAdjustment(key, { ...refund(ids.p1), projectId }),
      submitPaidHistory(key, { ...paidHistory(ids.p1), projectId }),
    ]) expect(await outcome(operation, database)).toEqual({ ok: false, code: "forbidden" });
    expect(await tableChecksums(client)).toEqual(before);
    const signup = await accepted(database, intakeEvent(key, {
      type: "signup", projectId, participant: { kind: "individual", externalId: "affiliate" },
    }));
    expect(await client`SELECT type FROM public.event WHERE id=${signup.eventId}`)
      .toMatchObject([{ type: "signup" }]);
  });

  it("keeps a native retry, exact paid manifest and both benefits of a single mixed purchase", async () => {
    const client = await migratedDatabase(cluster!, "mixed");
    const database = drizzle(client, { schema });
    const { p1 } = await createTenantWorld(client);
    const { projectId } = p1;
    const key = principal("workspaceA");
    await client`INSERT INTO partner.purchase_domain (id,project_id,engine,evidence) VALUES
      ('native-buyers','p1-project','native','approved'), ('other','p1-project','partner','verified')`;
    await client`INSERT INTO partner.purchase_scope (project_id,participant_id,domain_id) VALUES
      ('p1-project','p1-referee','native-buyers'), ('p1-project','p1-referrer','other')`;
    await client`INSERT INTO partner.project_policy (project_id,ingress,customer_kind,mixed_evidence)
      VALUES ('p1-project','mixed','individual','separate populations')`;
    await client`INSERT INTO partner.event_definition (id,type,name) VALUES ('purchase-id','purchase','Purchase')`;
    await client.begin(async (tx) => {
      await tx`INSERT INTO partner.event (id,project_id,participant_id,definition_id,mode,profile,transport,
        business_key,metadata,rule_snapshot,outcome) VALUES ('foreign','p1-project','p1-referrer','purchase-id',
        'classic','partner','api','other-order','{"orderId":"other-order","orderAmount":10}',
        '{"revision":null,"rules":[]}','processed')`;
      await tx`INSERT INTO partner.purchase (id,project_id,event_id,buyer_id,source_namespace_id,resource_type,
        external_resource_id,mode,paid_minor,currency)
        VALUES ('foreign','p1-project','foreign','p1-referrer','p1-namespace','order','other-order','classic',1000,'USD')`;
    });
    const before = await tableChecksums(client);
    for (const externalId of [p1.referrerExternalId, "unmapped"]) {
      expect(await outcome(intakeEvent(key, purchase(projectId, externalId, "not-native")), database))
        .toEqual({ ok: false, code: "forbidden" });
      expect(await outcome(submitPaidHistory(key, {
        ...paidHistory(ids.p1), participant: { kind: "individual", externalId },
      }), database)).toEqual({ ok: false, code: "forbidden" });
    }
    const input = purchase(projectId, p1.refereeExternalId, "mine");
    expect(await outcome(intakeEvent(key, purchase(projectId, p1.refereeExternalId, "other-order")), database))
      .toEqual({ ok: false, code: "conflict" });
    expect(await outcome(intakePurchaseAdjustment(key, {
      ...refund(ids.p1), resourceType: "order", externalResourceId: "other-order",
    }), database)).toEqual({ ok: false, code: "conflict" });
    expect(await tableChecksums(client)).toEqual(before);

    // Stack an independently published bonus with the world's once rule.
    const effectiveAt = tenantWorldStart.toISOString();
    await client`INSERT INTO public.benefit_rule (id,project_id,program_id,event_type,beneficiary_role,purpose,name,initial_effective_at)
      VALUES ('bonus','p1-project','p1-program','purchase','referrer','bonus','Bonus',${effectiveAt})`;
    await client`INSERT INTO public.reward_terms_version (id,project_id,program_id,rule_id,beneficiary_role,benefit_kind,
      version,published_at,effective_at,enabled,calculation,fixed_amount_minor,currency,currency_exponent,duration_mode,author,change_note)
      VALUES ('bonus-v1','p1-project','p1-program','bonus','referrer','credit',1,${effectiveAt},
        ${effectiveAt},true,'fixed',25,'USD',2,'once','system:seed','Bonus')`;
    await accepted(database, intakeEvent(key, {
      type: "signup", projectId, participant: input.participant, occurredAt: "2024-01-02T00:00:00Z",
    }));
    const batch = { projectId, now: later() };
    await processed(database, processAttributionBatch(key, batch));
    // The existing native identity remains in scope through its retired ID.
    await accepted(database, rekeyParticipant(key, {
      projectId, participant: input.participant, newExternalId: "renamed-native",
    }));
    const correction = await accepted(database, intakePurchaseAdjustment(key, {
      ...refund(ids.p1), resourceType: "order", externalResourceId: "mine",
    }));
    expect(correction.purchaseId).toBeNull();
    const first = await accepted(database, intakeEvent(key, input));
    expect(await accepted(database, intakeEvent(key, input))).toEqual(first);
    const proof = await accepted(database, submitPaidHistory(key, {
      ...paidHistory(ids.p1),
      coverage: {
        from: tenantWorldStart.toISOString(),
        through: occurredAt,
        complete: true,
        purchaseKeys: [{ resourceType: "order", externalResourceId: "mine" }],
      },
    }));
    await processed(database, processAttributionBatch(key, batch));
    await processed(database, processRewardBatch(key, batch));
    expect(await client`SELECT external_resource_id FROM public.purchase`).toMatchObject([{ external_resource_id: "mine" }]);
    expect(await client`SELECT r.rule_id, a.anchor_history_evidence_id AS proof
      FROM public.earned_reward r JOIN public.benefit_allowance a ON a.id=r.allowance_id
      JOIN public.purchase p ON p.id=r.purchase_id WHERE p.event_id=${first.eventId} ORDER BY r.rule_id`)
      .toMatchObject([{ rule_id: "bonus", proof: proof.evidenceId }, { rule_id: p1.purchaseRuleId, proof: proof.evidenceId }]);
    expect(await client`SELECT a.processing_state, o.pending_adjustment_id FROM public.purchase_adjustment a
      JOIN partner.resource_owner o ON o.project_id=a.project_id AND o.purchase_id=a.purchase_id
      WHERE a.id=${correction.purchaseAdjustmentId} AND o.external_resource_id='mine' AND o.engine='native'`)
      .toMatchObject([{ processing_state: "complete", pending_adjustment_id: null }]);
  });

  it("retries a generated cross-engine collision in a savepoint, never replaces the selected code", async () => {
    const client = await migratedDatabase(cluster!, "codekeys");
    const database = drizzle(client, { schema });
    const { p1, p2 } = await createTenantWorld(client);
    await client`INSERT INTO partner.project_policy (project_id,ingress,customer_kind)
      VALUES ('p1-project','partner','individual')`;
    await client`INSERT INTO partner.program (id,project_id,template_id,name,mode,status)
      VALUES ('partner-one','p1-project','single-sided','One','classic','active')`;
    await client`INSERT INTO partner.code (id,project_id,program_id,participant_id,code,is_active)
      VALUES ('chosen','p1-project','partner-one','p1-referrer','abc1234567',false)`;
    const generated = ["Abc1234567", "fresh12345"];
    const issue = (draw: () => string) => database.transaction(async (tx) => {
      await lockProgramParticipant(tx, p2.projectId, p2.refereeParticipantId);
      return participantRefCode(tx, p2.projectId, p2.refereeParticipantId, p2.programId, draw);
    });
    await expect(issue(() => "abc1234567")).rejects.toThrow("No free referral code after 5 attempts.");
    expect(await issue(() => generated.shift()!)).toMatchObject({ code: "fresh12345" });
    await expect(client`INSERT INTO partner.code (id,project_id,program_id,participant_id,code)
      VALUES ('denied',${p1.projectId},'partner-one',${p1.referrerParticipantId},'fresh12345')`)
      .rejects.toMatchObject({ code: "23505" });
    expect(await client`SELECT code,is_active FROM partner.code`).toMatchObject([{ code: "abc1234567", is_active: false }]);
    expect(await client`SELECT code FROM public.referral_code WHERE participant_id=${p2.refereeParticipantId}`)
      .toMatchObject([{ code: "fresh12345" }]);
  });
});

describe("API key environments", () => {
  const signup = (projectId: string) => ({
    type: "signup",
    projectId,
    participant: { kind: "individual", externalId: "environment-signup" },
  });

  it("refuses a Live API key on a Sandbox Project and writes nothing", async () => {
    const before = await tableChecksums(sql);
    expect(
      await outcome(
        intakeEvent(
          principal("workspaceA", "live"),
          signup(world.p1.sandboxProjectId),
        ),
      ),
    ).toEqual({ ok: false, code: "environment_mismatch" });
    expect(await tableChecksums(sql)).toEqual(before);
  });

  it("refuses another Workspace's Sandbox as not found", async () => {
    expect(
      await outcome(
        intakeEvent(
          principal("workspaceB", "sandbox"),
          signup(world.p1.sandboxProjectId),
        ),
      ),
    ).toEqual({ ok: false, code: "not_found" });
  });

  it("accepts a key on a Project of its environment, and a Console user on both", async () => {
    const console: Principal = {
      workspaceId: world.workspaceA,
      kind: "user",
      id: "workspaceA-admin",
    };
    for (const [actor, projectId] of [
      [principal("workspaceA", "sandbox"), world.p1.sandboxProjectId],
      [principal("workspaceA", "live"), world.p2.projectId],
      [console, world.p2.sandboxProjectId],
    ] as const)
      expect(
        await outcome(intakeEvent(actor, signup(projectId))),
      ).toMatchObject({ ok: true });
  });
});
