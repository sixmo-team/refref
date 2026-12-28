import type { FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import type { ApiEnv } from "../env.js";
import { profileForHost } from "./partner/profile.js";

const readSpec = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const native = readSpec("openapi.yaml");

export default async function openapiRoutes(fastify: FastifyInstance, { env }: { env: ApiEnv }) {
  fastify.get("/openapi", async (_request, reply) => reply.type("text/yaml").send(native));

  if (!env.PARTNER_ORIGIN) return;
  // Fail startup if an enabled surface was shipped without its document.
  const profileOf = profileForHost(env);
  const partner = readSpec("partner-openapi.yaml");
  const direct = env.CLASSIC_API_ORIGIN ? readSpec("classic-openapi.yaml") : undefined;
  fastify.get("/tracking/openapi", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const profile = profileOf(request.headers.host);
    if (!profile) {
      reply.callNotFound();
      return reply;
    }
    return reply.type("text/yaml").send(profile === "direct" ? direct : partner);
  });
}
