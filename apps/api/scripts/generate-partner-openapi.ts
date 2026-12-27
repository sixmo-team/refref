import { writeFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { pathToFileURL } from "node:url";
import {
  adjustmentRequestSchema,
  adjustmentResponseSchema,
  classicPurchaseSchema,
  classicSignupSchema,
  landingContextRequestSchema,
  landingContextResponseSchema,
  legacyProgramSchema,
  legacyWidgetConfigSchema,
  legacyWidgetRequestSchema,
  minorPurchaseRequestSchema,
  minorPurchaseResponseSchema,
  partnerOfferAction,
  partnerOfferContracts,
  referralCodeResolutionSchema,
  resolveReferralRequestSchema,
  type PartnerOfferOperation,
} from "@refref/api-contracts/v1";
import { legacyWidgetDefaults, type PartnerAction } from "@refref/types";
import { stringify } from "yaml";
import { z } from "zod";
import { classicPaths, type ClassicProfile } from "../src/routes/partner/profile.js";
import { jsonSchemaComponent } from "./openapi-components.js";

const check = z.strictObject({ ok: z.boolean() });
const health = check.extend({
  service: z.literal("refref-api"),
  checks: z.strictObject({ api: check, database: check }),
});
const apiError = z.strictObject({ error: z.string(), message: z.string() });
const directError = z.strictObject({ success: z.literal(false), message: z.string() });
const partnerError = directError.extend({ code: z.string(), statusCode: z.int() });
const purchaseAck = z.strictObject({
  success: z.literal(true), eventId: z.string(), message: z.literal("Purchase tracked successfully."),
});
// enabledPlatforms uses a type-only transform to preserve key order. Its wire
// value is the exact set of classic channel flags, not an arbitrary record.
const widgetResponse = legacyWidgetConfigSchema.extend({
  enabledPlatforms: z.record(z.enum(Object.keys(legacyWidgetDefaults.enabledPlatforms)), z.boolean()),
});

/** Generate only components reachable on this authority. No dependency on a
 * running API, database, deployment URL or signing material. */
export function classicDocument(profile: ClassicProfile) {
  const partner = profile === "partner";
  const schemas: Record<string, object> = {};
  const paths: Record<string, object> = {};
  function json(name: string, schema: z.ZodType, io: "input" | "output" = "output") {
    schemas[name] = jsonSchemaComponent(name, schema, io);
    return { "application/json": { schema: { $ref: `#/components/schemas/${name}` } } };
  }
  const checkResult = json("HealthResponse", health);
  for (const [path, operationId] of [["/", "getRootHealth"], ["/health", "getHealth"]] as const) {
    paths[path] = { get: {
      operationId, tags: ["Health"], security: [],
      responses: {
        200: { description: "Healthy", content: checkResult },
        503: { description: "Database unavailable", content: checkResult },
      },
    } };
  }
  paths["/openapi"] = { get: {
    operationId: "getOpenApiDocument", security: [],
    responses: { 200: { description: "This OpenAPI document", content: { "text/yaml": { schema: { type: "string" } } } } },
  } };

  const failure = partner ? partnerError : directError;
  const access = json("AccessError", apiError);
  const processing = json("TrackingError", failure);
  const either = json("AccessOrTrackingError", z.union([apiError, failure]));
  function errors(content: typeof access, ...statuses: number[]) {
    return Object.fromEntries(statuses.map(status => [status, { description: STATUS_CODES[status], content }]));
  }
  const apiKey = [{ ApiKey: [] }];
  const versioned = (path: string) => `/v1${path.replace(/:(\w+)/g, "{$1}")}`;
  paths[versioned(classicPaths.program)] = { get: {
    operationId: "getProgram", security: apiKey, "x-partner-actions": ["classic"],
    parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", minLength: 1 } }],
    responses: {
      200: { description: "Published program", content: json("ProgramResponse", z.strictObject({
        success: z.literal(true), data: legacyProgramSchema,
      })) },
      ...errors(access, 401, 403, 404, 429, 500, 503),
    },
  } };
  paths[versioned(classicPaths.widget)] = { post: {
    operationId: "initWidget", security: [{ WidgetJWT: [] }],
    description: "The productId must match the signed productId. A participantId in the body never selects the subject.",
    requestBody: { required: true, content: json("WidgetRequest", legacyWidgetRequestSchema, "input") },
    responses: {
      200: { description: "Widget configuration and referral link", content: json("WidgetResponse", widgetResponse) },
      ...errors(access, 400, 401, 403, 404, 413, 415, 429, 500, 503),
    },
  } };

  function post(path: string, operationId: string, actions: PartnerAction[], request: z.ZodType,
    response: z.ZodType, description: string, ...serviceErrors: number[]) {
    paths[versioned(path)] = { post: {
      operationId, security: apiKey, "x-partner-actions": actions, description,
      requestBody: { required: true, content: json(`${operationId}Request`, request, "input") },
      responses: {
        200: { description: "Accepted", content: json(`${operationId}Response`, response) },
        ...errors(access, 401, 429),
        ...errors(processing, 400, 413, 415, ...serviceErrors),
        // A 403 can come from the key guard or the operation. Service outages
        // on dedicated keys also return 503, unlike classic processing errors.
        ...errors(either, 403),
        ...errors(actions.length === 1 && actions[0] === "classic" ? access : either, 503),
      },
    } };
  }
  post(classicPaths.signup, "trackSignup", ["classic"], classicSignupSchema,
    purchaseAck.extend({ message: z.literal("Signup tracked successfully.") }),
    partner ? "Records a signup at receipt time. A code can supply the missing programId."
      : "Records a signup at receipt time. Without programId the event remains unscoped even with a referral code.",
    404, 409, 500);
  post(classicPaths.purchase, "trackPurchase", partner ? ["classic", "purchase"] : ["classic"],
    partner ? z.union([classicPurchaseSchema, minorPurchaseRequestSchema]) : classicPurchaseSchema,
    partner ? z.union([purchaseAck, minorPurchaseResponseSchema]) : purchaseAck,
    partner ? "Use classic for major units or purchase for a frozen minor-unit order. Never mix the two forms."
      : "Major units only. Currency defaults to USD. The event ID does not confirm a payout.",
    404, 409, 500);

  if (partner) {
    post(classicPaths.resolve, "resolveReferralCode", ["resolve"], resolveReferralRequestSchema,
      referralCodeResolutionSchema, "Read frozen checkout terms without accepting a purchase.", 404, 409, 422);
    post(classicPaths.landing, "readLandingContext", ["landing:read"], landingContextRequestSchema,
      landingContextResponseSchema, "Server only. Requires explicit permission; browser-originated requests are denied.");
    for (const op of Object.keys(partnerOfferContracts) as PartnerOfferOperation[]) {
      const { request, response } = partnerOfferContracts[op];
      const action = partnerOfferAction(op);
      post(classicPaths.offer(op), `offer_${op}`, [action], request, response,
        `Offer ${op}. Requires the ${action} grant for this program.`, 404, 409);
    }
    post(classicPaths.adjust, "adjustOffer", ["adjust"], adjustmentRequestSchema, adjustmentResponseSchema,
      "Record a purchase adjustment. Pending or review is not an applied adjustment.", 404, 409);
  }
  return {
    openapi: "3.1.0",
    info: {
      title: partner ? "RefRef Partner API" : "RefRef Classic API",
      version: "0.1.0",
      description: "JSON bodies are limited to 256 KiB. Schemas describe structural validation; ownership, history and arithmetic are checked by the server. An API key needs the listed action for the submitted form.",
    },
    servers: [{ url: partner ? "/tracking" : "/" }],
    paths,
    components: {
      securitySchemes: {
        ApiKey: { type: "apiKey", in: "header", name: "X-Api-Key", description: "Server-side only. Never send a key to the browser." },
        WidgetJWT: { type: "http", scheme: "bearer", bearerFormat: "JWT",
          description: "Classic HS256 JWT issued by the merchant backend. Requires productId, sub, iat and exp. Maximum lifetime one hour. No API key." },
      },
      schemas,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const profile of ["partner", "direct"] as const) {
    const name = profile === "partner" ? "partner-openapi.yaml" : "classic-openapi.yaml";
    writeFileSync(new URL(`../${name}`, import.meta.url),
      stringify(classicDocument(profile), { aliasDuplicateObjects: false, lineWidth: 0 }));
  }
}
