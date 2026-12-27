export { refrefAnalytics } from "./plugin";
export type {
  RefRefPluginOptions,
  SignupTrackingData,
  TrackingResponse,
  SignupTrackingPayload,
  PurchaseTrackingPayload,
  TrackingEventData,
} from "./types";
export { RefRefAPIClient, type ReferralApiResult } from "./utils/api-client";
export {
  referralCodeResolutionSchema,
  resolveReferralRequestSchema,
  referralSnapshotV1Schema,
  minorPurchaseRequestSchema,
  minorPurchaseResponseSchema,
  type ReferralCodeResolution,
  type ReferralSnapshotV1,
  type FrozenPurchase as MinorPurchaseRequest,
  type PurchaseAck as MinorPurchaseResponse,
} from "@refref/api-contracts/v1";
export {
  extractRefcodeFromRequest,
  extractRefcodeFromContext,
} from "./utils/cookie";
