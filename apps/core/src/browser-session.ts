import type { FastifyInstance } from "fastify";
import type { Auth } from "@refref/auth";
import { verifiedPerson } from "@refref/coredb";
import { sendAppsV1Error, type RequestLimit } from "@refref/utils";
import { cookieSession, privateNoStore } from "./auth.js";

export interface BrowserScope {
  auth: Auth;
  trustedOrigins: ReadonlySet<string>;
  appOrigin: string;
  requestLimit: RequestLimit;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Null only on a public rules read. Never derived from the request body or API key. */
    appUserId: string | null;
  }
  interface FastifyContextConfig {
    /** Partner writes pin the signed-in person. Invite additionally requires the Console origin. */
    sessionPolicy?: "partner" | "invite" | "rules";
  }
}

/** Install on each child scope, not the prefix: unknown /apps/v1 routes must stay 404. */
export function guardBrowserRoutes(app: FastifyInstance, { auth, trustedOrigins, appOrigin }: BrowserScope) {
  app.removeContentTypeParser("text/plain");
  app.decorateRequest("appUserId", null);
  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", privateNoStore);
    const policy = request.routeOptions.config.sessionPolicy;
    const write = request.method !== "GET" && request.method !== "HEAD";
    if (write && !trustedOrigins.has(request.headers.origin ?? ""))
      return sendAppsV1Error(reply, "FORBIDDEN", "Origin not allowed.");
    if (policy === "invite" && request.headers.origin !== appOrigin)
      return sendAppsV1Error(reply, "FORBIDDEN", "Console origin required.");

    const session = await cookieSession(auth, request.headers.cookie);
    const userId = session?.user.id ?? null;
    const document = policy === "rules" && !write;
    if (!userId && !document) return sendAppsV1Error(reply, "AUTH_REQUIRED", "Sign in to continue.");
    const expected = request.headers["x-refref-user"];
    if ((expected !== undefined || (write && policy !== undefined)) && expected !== userId)
      return sendAppsV1Error(reply, "FORBIDDEN", "Session has changed.");
    // The rules service itself determines whether the requested edition is public.
    if (userId && !document && !await verifiedPerson(app.db, userId))
      return sendAppsV1Error(reply, "FORBIDDEN", "Verified person required.");
    request.appUserId = userId;
  });
}
