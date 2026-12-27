import { createHash } from "node:crypto";
import { legacyWidgetClaimsSchema, legacyWidgetRequestSchema, type LegacyClaims } from "@refref/api-contracts/v1";
import { consumeRequestLimit, schema } from "@refref/coredb";
import { Database } from "@refref/coredb/effect";
import { initializeLegacyWidget } from "@refref/referral";
import { shareUrl } from "@refref/types";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { decodeJwt, errors, jwtVerify } from "jose";
import type { ApiEnv } from "../../env.js";
import { classicPaths, classicProfile } from "./profile.js";

declare module "fastify" {
  interface FastifyRequest {
    legacyWidgetUser?: { workspaceId: string; claims: LegacyClaims };
  }
}

const failures = {
  400: ["Bad Request", "Invalid widget request"],
  401: ["Unauthorized", "Invalid or expired token"],
  403: ["Forbidden", "Widget access denied"],
  404: ["Not Found", "Widget configuration not found for this program."],
  413: ["Payload Too Large", "Request body too large"],
  415: ["Unsupported Media Type", "JSON content type required"],
  429: ["Too Many Requests", "Widget rate limit exceeded"],
  500: ["Internal Server Error", "An unexpected error occurred"],
  503: ["Service Unavailable", "Widget authentication unavailable"],
} as const;
function refuse(reply: FastifyReply, status: keyof typeof failures) {
  const [error, message] = failures[status];
  return reply.code(status).send({ error, message });
}

async function authenticate(request: FastifyRequest, reply: FastifyReply) {
  if (request.headers.authorization === undefined)
    return reply.code(401).send({ error: "Unauthorized", message: "Missing authorization header" });
  const token = /^Bearer ([^\s]+)$/.exec(request.headers.authorization)?.[1];
  if (!token || request.headers["x-api-key"] !== undefined) return refuse(reply, 401);
  try {
    // Unverified data can select only the verification key. Never look up a
    // program (native or otherwise) or count a subject until verification.
    const parsed = legacyWidgetClaimsSchema.safeParse(decodeJwt(token));
    if (!parsed.success) return refuse(reply, 401);
    const { productId } = parsed.data;
    const [current, ambiguous] = await request.db.selectDistinct({ secret: schema.projectSecrets.clientSecret,
      workspaceId: schema.project.workspaceId }).from(schema.projectSecrets)
      .innerJoin(schema.project, eq(schema.project.id, schema.projectSecrets.projectId))
      .where(eq(schema.projectSecrets.projectId, productId)).limit(2);
    if (!current?.secret || ambiguous) return refuse(reply, 401);
    const { protectedHeader, payload } = await jwtVerify(token, new TextEncoder().encode(current.secret), {
      algorithms: ["HS256"], requiredClaims: ["iat", "exp", "sub"], maxTokenAge: 3600,
    });
    if (protectedHeader.typ !== undefined && protectedHeader.typ !== "JWT") return refuse(reply, 401);
    const verified = legacyWidgetClaimsSchema.safeParse(payload);
    if (!verified.success || verified.data.productId !== productId) return refuse(reply, 401);
    const { sub, email, name } = verified.data;
    // Share both budgets across replicas and B/F. Opaque identifiers may
    // contain separators; don't store the signed subject in the rate table.
    const key = createHash("sha256").update(JSON.stringify([productId, sub])).digest("hex");
    for (const [bucket, max] of [[`participant:${key}`, 60], [`project:${productId}`, 10_000]] as const) {
      const limit = await consumeRequestLimit(request.db, `partner:widget:${bucket}`, 60_000);
      if (limit.current > max) {
        reply.header("retry-after", String(Math.max(1, Math.ceil(limit.ttl / 1000))));
        return refuse(reply, 429);
      }
    }
    request.legacyWidgetUser = { workspaceId: current.workspaceId, claims: { productId, sub, email, name } };
  } catch (error) {
    if (error instanceof errors.JOSEError) return refuse(reply, 401);
    request.log.error("Classic widget verification unavailable");
    return refuse(reply, 503);
  }
}

export function registerPartnerWidget(app: FastifyInstance, env: ApiEnv) {
  if (!env.PARTNER_ORIGIN) return;
  const partner = new URL(env.PARTNER_ORIGIN);

  app.decorateRequest("legacyWidgetUser", undefined);
  app.post(classicPaths.widget, {
    bodyLimit: 256 * 1024,
    onRequest: [
      async (request, reply) => {
        reply.header("cache-control", "private, no-store");
        if (!classicProfile(request.headers.host, env)) {
          reply.callNotFound();
          return reply;
        }
      },
      authenticate,
      async (request, reply) => {
        if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
          return refuse(reply, 415);
      },
    ],
    errorHandler(error: unknown, request, reply) {
      if (error instanceof Error && "statusCode" in error && (error.statusCode === 400 || error.statusCode === 413))
        return refuse(reply, error.statusCode);
      request.log.error("Classic widget initialization failed");
      return refuse(reply, 500);
    },
  }, async (request, reply) => {
    const { workspaceId, claims } = request.legacyWidgetUser!;
    const body = legacyWidgetRequestSchema.safeParse(request.body);
    if (!body.success) return refuse(reply, 400);
    const profile = classicProfile(request.headers.host, env)!;
    const base = profile === "direct" ? env.CLASSIC_REFER_ORIGIN! : `${partner.origin}/r`;
    return Effect.runPromise(initializeLegacyWidget(workspaceId, claims, body.data, profile).pipe(
      Effect.provideService(Database, request.db),
      Effect.match({
        onSuccess: ({ config, code }) => ({ ...config, referralLink: shareUrl(base, code) }),
        onFailure: failure => {
          switch (failure.code) {
            case "invalid": return refuse(reply, 400);
            case "not_found": return refuse(reply, 404);
            case "forbidden":
            case "conflict": return refuse(reply, 403);
            default: throw failure;
          }
        },
      }),
    ));
  });
}
