import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { partnerLanding } from "@refref/referral";
import { sendV1Error } from "@refref/utils";

type Params = { code: string; productSlug?: string };

export default async function partnerRedirects(app: FastifyInstance, options: { host: string }) {
  const constraints = { host: options.host };
  const config = { rateLimit: { max: 100, timeWindow: "1 minute" } };
  async function redirect(request: FastifyRequest<{ Params: Params }>, reply: FastifyReply) {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    const { code, productSlug } = request.params;
    const target = await partnerLanding(request.db, code, productSlug);
    if (target === undefined && code === "health" && productSlug === undefined)
      return reply.send({ status: "ok", service: "refer" });
    if (!target) return sendV1Error(reply, "NOT_FOUND", "Referral link not found");
    return reply.code(307).redirect(target);
  }
  app.get<{ Params: Params }>("/r/:code", { constraints, config }, redirect);
  app.get<{ Params: Params }>("/r/:productSlug/:code", { constraints, config }, redirect);
}
