import type { BetterAuthPlugin } from "better-auth";
import type { RefRefPluginOptions } from "./types";
import { RefRefAPIClient } from "./utils/api-client";
import { extractRefcodeFromContext } from "./utils/cookie";

export function refrefAnalytics(options: RefRefPluginOptions): BetterAuthPlugin {
  const { productId, programId, cookieName, customSignupTrack } = options;
  if (!productId?.trim()) throw new Error("RefRef requires a productId");
  const client = new RefRefAPIClient(options.apiKey, options.apiUrl);
  const id = "refref-analytics";
  return {
    id,
    init(auth) {
      if (options.disableSignupTracking) return;
      if ((auth.options.plugins?.filter((plugin) => plugin.id === id).length ?? 0) > 1)
        throw new Error("Choose one RefRef signup plugin");
      return {
        options: {
          databaseHooks: {
            user: {
              create: {
                async after(user, context) {
                  try {
                    const payload = {
                      userId: user.id,
                      email: user.email,
                      name: user.name,
                      // Middleware can create users before Better Call binds getCookie.
                      refcode: context ? extractRefcodeFromContext(context, cookieName) : undefined,
                    };
                    const event = { timestamp: new Date().toISOString(), productId, programId };
                    if (customSignupTrack) {
                      await customSignupTrack({ ...event, ...payload });
                      return;
                    }
                    const result = await client.trackSignup({ ...event, payload });
                    if (result.success) return;
                  } catch {
                    // Account creation must survive failures of an operator's callback, too.
                  }
                  auth.logger.error("RefRef signup tracking failed");
                },
              },
            },
          },
        },
      };
    },
  };
}
