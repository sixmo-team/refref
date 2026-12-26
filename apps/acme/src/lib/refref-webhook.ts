import { webhookEventSchemas } from "@refref/api-contracts/v1";
import { maxCustomQuantity } from "@refref/types";
import { z } from "zod";
import { getUserById } from "./state";
import { grantStorage, storageGrant, markVoided, removeGrant } from "./storage";

/** The custom unit that ACME maps to bonus storage. */
const storageUnitKey = "storage_mb";
const eventType = z.object({ type: z.string().min(1) });

/** Ignore unrelated event types but require the full v1 contract for effects. */
export function parseRefRefEvent(rawBody: Uint8Array) {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return null;
  }
  const envelope = eventType.safeParse(value);
  if (!envelope.success) return null;
  const { type } = envelope.data;
  if (type !== "reward.earned" && type !== "reward.voided")
    return { type: "other" } as const;
  const parsed = webhookEventSchemas[type].safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Applies one verified event and returns the status to answer.
 * - `reward.earned` of the storage unit for an ACME user: grants the quantity
 *   once (204, which records the fulfillment). An unknown user gets 404, so
 *   RefRef retries. Another `reward.earned` gets 202: received, not granted,
 *   so RefRef records no fulfillment.
 * - `reward.voided`: takes back granted storage and tells RefRef (204); a
 *   failed call gets 502, so RefRef retries and the grant stays until then.
 * - Any other event type: nothing to do (204).
 */
export async function applyRefRefEvent(
  event: NonNullable<ReturnType<typeof parseRefRefEvent>>,
  projectId: string,
  signedId: string,
  revoke: (rewardId: string) => Promise<void>,
): Promise<number> {
  if (event.type === "other") return 204;
  const { reward } = event.data;
  if (event.projectId !== projectId || reward.projectId !== projectId) return 403;
  const { beneficiary, benefitKind, custom, discount, money } = reward;
  if (event.id !== signedId || !reward.id.trim() || !beneficiary.externalId.trim() ||
      !beneficiary.participantId.trim() ||
      (benefitKind === "custom") !== !!custom || (benefitKind === "discount") !== !!discount ||
      (benefitKind === "cash" || benefitKind === "credit") !== !!money ||
      (custom && (custom.quantity < 1 || custom.quantity > maxCustomQuantity)) ||
      (event.type === "reward.voided" && !reward.void?.id.trim())) return 400;
  const storage = beneficiary.kind === "individual" && custom?.unitKey === storageUnitKey;
  const existing = storageGrant(reward.id);
  if (existing && (!storage || existing.userId !== beneficiary.externalId ||
      existing.megabytes !== custom?.quantity)) return 400;
  if (event.type === "reward.voided") {
    markVoided(reward.id);
    if (!existing) return 204;
    // The grant goes only after RefRef records the revocation, so a retry
    // after a failed call revokes again.
    try {
      await revoke(reward.id);
    } catch {
      return 502;
    }
    removeGrant(reward.id);
    return 204;
  }
  if (!storage || !custom || reward.void) return 202;
  const userId = beneficiary.externalId;
  if (!getUserById(userId)) return 404;
  // A Reward voided here earlier is not granted.
  return grantStorage(reward.id, userId, custom.quantity) ? 204 : 202;
}
