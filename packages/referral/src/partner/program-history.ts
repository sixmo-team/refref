import { z } from "zod";

const mail = z.looseObject({ enabled: z.boolean(), subject: z.string(), template: z.string() });
const notifications = z.looseObject({
  welcomeEmail: mail.optional(), successEmail: mail.optional(),
  inApp: z.looseObject({ progressUpdates: z.boolean(), rewardNotifications: z.boolean() }).optional(),
  installation: z.unknown().optional(),
});
const actionReward = z.looseObject({ amount: z.number(), currency: z.string().regex(/^[A-Z]{3}$/).optional() });

// Read-only B/F metadata. Neither these actions nor a completed installation
// prove a payable rule, successful delivery or current enrollment.
export function programHistory(config: Record<string, unknown> | null) {
  const actions = config?.actions;
  const action = Array.isArray(actions) ? actions.find(item => item?.actionId === "referral") : null;
  const reward = actionReward.safeParse(action?.reward).data ?? null;
  const notification = notifications.safeParse(config?.notification).data ?? null;
  const installation = notification?.installation;
  const installationComplete = !!installation && typeof installation === "object" &&
    "completed" in installation && installation.completed === true;
  return { reward, notification, installationComplete };
}
