import type { DBType } from "@refref/coredb";
import type * as FastifyModule from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { classicDocument } from "../scripts/generate-partner-openapi.js";
import { buildApp } from "../src/app.js";
import { silentProductionEnv } from "./utils/env.js";
import { makeDb } from "./utils/fixtures.js";

// Observe the complete application, including encapsulated plugins, as in the
// native contract test. No handler or authorization hook is replaced.
vi.unmock("@refref/coredb");
const registered = vi.hoisted(() => new Set<string>());
vi.mock("fastify", async (original) => {
  const fastify = await original<typeof FastifyModule>();
  return {
    ...fastify,
    default: (options?: FastifyModule.FastifyServerOptions) =>
      fastify.default(options).addHook("onRoute", ({ method, url }) => {
        for (const verb of [method].flat())
          registered.add(`${verb} ${url.replace(/:(\w+)/g, "{$1}")}`);
      }),
  };
});

const partner = "partner.example.test:4310";
const direct = "classic-api.example.test:4310";
const env = {
  ...silentProductionEnv,
  TRUST_PROXY: true,
  PARTNER_ORIGIN: `https://${partner}`,
  CLASSIC_API_ORIGIN: `https://${direct}`,
  CLASSIC_REFER_ORIGIN: "https://classic-refer.example.test:4310",
};
const db = makeDb();
let app: FastifyModule.FastifyInstance;

const media = z.object({ schema: z.record(z.string(), z.unknown()) });
const body = z.object({ content: z.record(z.string(), media).optional() });
const operation = z.object({
  security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
  requestBody: body.extend({ required: z.boolean() }).optional(),
  responses: z.record(z.string(), body),
  "x-partner-actions": z.array(z.string()).optional(),
});
const document = z.object({
  servers: z.array(z.object({ url: z.string() })).length(1),
  paths: z.record(z.string(), z.record(z.string(), operation)),
  components: z.object({ schemas: z.record(z.string(), z.record(z.string(), z.unknown())) }),
});
type Document = z.infer<typeof document>;

function getSpec(host: string, url = "/tracking/openapi") {
  const other = host === partner ? direct : partner;
  return app.inject({ url, headers: { host, origin: `https://${other}`, "x-forwarded-host": other } });
}

async function served(host: string, url?: string) {
  const response = await getSpec(host, url);
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toMatch(/^text\/yaml/);
  const spec = parse(response.body);
  if (!url) {
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(spec).toEqual(classicDocument(host === partner ? "partner" : "direct"));
    expect(response.body).not.toMatch(/\.example\.test|localhost|clientSecret|BETTER_AUTH_SECRET/);
    const referenced = new Set<string>();
    function visit(node: unknown) {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (key !== "$ref") {
          visit(value);
          continue;
        }
        const ref = z.string().regex(/^#\/components\/schemas\/\w+(?:\/\$defs\/\w+)?$/).parse(value);
        referenced.add(ref.split("/")[3]!);
        expect(spec).toHaveProperty(ref.slice(2).split("/"));
      }
    }
    visit(spec);
    expect([...referenced].sort()).toEqual(Object.keys(spec.components.schemas).sort());
  }
  return document.parse(spec);
}

function routes(doc: Document) {
  const base = doc.servers[0]!.url;
  const prefix = base === "/tracking" ? base : "";
  return Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.keys(item).map(method => `${method.toUpperCase()} ${prefix}${path}`));
}

function component(doc: Document, content: z.infer<typeof body>) {
  const ref = content.content?.["application/json"]?.schema.$ref;
  const name = z.string().regex(/^#\/components\/schemas\/\w+$/).parse(ref).split("/").at(-1)!;
  const schema = doc.components.schemas[name];
  if (!schema) throw new Error(`Missing component ${name}`);
  return schema;
}

beforeAll(async () => {
  app = await buildApp({ env, db: db as unknown as DBType });
  await app.ready();
});
afterAll(async () => { await app.close(); });

describe("openapiByOrigin", () => {
  it("publishes only the direct allowlist and covers the real native and tracking registrations", async () => {
    const native = await served("api.example.test", "/openapi");
    const f = await served(partner);
    const b = await served(direct);
    expect(b.servers).toEqual([{ url: "/" }]);
    expect(f.servers).toEqual([{ url: "/tracking" }]);
    expect(routes(b).sort()).toEqual([
      "GET /", "GET /health", "GET /openapi", "GET /v1/programs/{id}",
      "POST /v1/track/signup", "POST /v1/track/purchase", "POST /v1/widget/init",
    ].sort());
    expect(native.paths["/v1/track/signup"]).toBeUndefined();
    expect(native.paths["/v1/widget/init"]!.post!.requestBody).toBeUndefined();
    expect(routes(native).some(route => route.includes("/tracking/"))).toBe(false);
    // Gateway probes are not API routes. Only the two B/F tracking POSTs
    // have a legacy trailing-slash spelling of the canonical operation.
    const documented = [...routes(native), ...routes(f).filter(route =>
      route !== "GET /tracking/" && route !== "GET /tracking/health"),
      "POST /tracking/v1/track/signup/", "POST /tracking/v1/track/purchase/"];
    const actual = [...registered].filter(route => route !== "OPTIONS *" &&
      !(route.startsWith("HEAD ") && registered.has(route.replace(/^HEAD /, "GET "))));
    expect(documented.sort()).toEqual(actual.sort());
    for (const host of ["unknown.example.test", "classic-api.example.test"])
      expect((await getSpec(host)).statusCode).toBe(404);
  });

  it("requires the advertised credential and JSON body on each business operation", async () => {
    for (const host of [direct, partner]) {
      const spec = await served(host);
      for (const [path, methods] of Object.entries(spec.paths)) {
        for (const [verb, op] of Object.entries(methods)) {
          if (!path.startsWith("/v1/")) {
            expect(op.security).toEqual([]);
            continue;
          }
          expect(op.security).toEqual(path === "/v1/widget/init" ? [{ WidgetJWT: [] }] : [{ ApiKey: [] }]);
          if (verb === "post") {
            expect(op.requestBody?.required).toBe(true);
            component(spec, op.requestBody!);
          } else expect(op.requestBody).toBeUndefined();
          component(spec, op.responses[200]!);
          const response = await app.inject({
            method: verb === "post" ? "POST" : "GET",
            url: `/tracking${path.replace("{id}", "sample")}`,
            headers: { host },
          });
          expect(response.statusCode).toBe(401);
          expect(z.fromJSONSchema(component(spec, op.responses[401]!)).parse(response.json()))
            .toMatchObject({ error: "Unauthorized" });
        }
      }
      for (const url of ["/", "/health"]) {
        const responses = spec.paths[url]!.get!.responses;
        for (const status of [200, 503]) {
          if (status === 503) db.execute.mockRejectedValueOnce(new Error("private database detail"));
          const response = await app.inject({ url, headers: { host } });
          expect(response.statusCode).toBe(status);
          expect(z.fromJSONSchema(component(spec, responses[status]!)).parse(response.json()))
            .toMatchObject({ ok: status === 200, checks: { database: { ok: status === 200 } } });
        }
      }
    }
  });

  it("separates major and frozen receipts, legacy widget input, landing access and Offer grants", async () => {
    const b = await served(direct);
    const f = await served(partner);
    const directPurchase = b.paths["/v1/track/purchase"]!.post!;
    const partnerPurchase = f.paths["/v1/track/purchase"]!.post!;
    expect(component(b, directPurchase.requestBody!)).toMatchObject({ properties: {
      payload: { required: expect.arrayContaining(["orderAmount", "orderId", "userId"]) },
    } });
    expect(component(b, directPurchase.responses[400]!).required).toEqual(["success", "message"]);
    expect(component(f, partnerPurchase.responses[400]!).required)
      .toEqual(expect.arrayContaining(["success", "message", "code", "statusCode"]));
    expect(component(b, directPurchase.responses[200]!)).toMatchObject({
      required: expect.arrayContaining(["eventId", "success", "message"]), additionalProperties: false,
    });
    expect(component(f, partnerPurchase.requestBody!)).toMatchObject({ anyOf: [
      { properties: { payload: { required: expect.arrayContaining(["orderAmount"]) } } },
      { additionalProperties: false, properties: { payload: { additionalProperties: false,
        required: expect.arrayContaining(["orderAmountMinor", "referralSnapshot", "customer"]) } } },
    ] });
    expect(component(f, partnerPurchase.responses[200]!)).toMatchObject({ anyOf: [
      { required: expect.arrayContaining(["eventId"]) },
      { required: expect.arrayContaining(["eventId", "rewards", "duplicate"]) },
    ] });
    for (const doc of [b, f]) {
      const widget = doc.paths["/v1/widget/init"]!.post!;
      expect(component(doc, widget.requestBody!).required).toEqual(["productId"]);
      expect(component(doc, widget.responses[200]!).required).toContain("referralLink");
    }
    for (const [path, action] of Object.entries({
      "referrals/resolve": "resolve", "landing-context": "landing:read",
      "offer/resolve": "offer:resolve", "offer/grant": "settle", "offer/adjust": "adjust",
    })) {
      expect(f.paths[`/v1/${path}`]!.post!["x-partner-actions"]).toEqual([action]);
      expect((await app.inject({ method: "POST", url: `/tracking/v1/${path}`, headers: { host: direct } })).statusCode).toBe(404);
    }
  });
});

it.each([direct, partner])("public %s YAML exposes distinct live Health operations on a warm read", async host => {
  await getSpec(host);
  const start = performance.now();
  const response = await getSpec(host);
  expect(performance.now() - start).toBeLessThan(100);
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toMatch(/^text\/yaml/);
  const spec = parse(response.body);
  expect(spec).toMatchObject({ openapi: "3.1.0", info: {
    title: host === direct ? "RefRef Classic API" : "RefRef Partner API", version: "0.1.0",
  } });
  for (const [path, operationId] of [["/", "getRootHealth"], ["/health", "getHealth"]] as const) {
    const operation = spec.paths[path].get;
    expect(operation).toMatchObject({ operationId, tags: ["Health"] });
    for (const status of [200, 503]) {
      const schema = operation.responses[status].content["application/json"].schema;
      expect(schema).toEqual({ $ref: "#/components/schemas/HealthResponse" });
      expect(spec.components.schemas.HealthResponse.required).toEqual(expect.arrayContaining(["service", "ok", "checks"]));
    }
  }
});
