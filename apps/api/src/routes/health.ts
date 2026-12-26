import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { sql } from "drizzle-orm";

export default async function healthRoutes(fastify: FastifyInstance) {
  fastify.get("/", healthHandler);
  fastify.get("/health", healthHandler);
}

async function healthHandler(request: FastifyRequest, reply: FastifyReply) {
  const checks: Record<string, { ok: boolean }> = {
    api: { ok: true },
  };

  // Check database connection
  try {
    await request.db.execute(sql`SELECT 1`);
    checks.database = { ok: true };
  } catch (error) {
    request.log.error({ error }, "Database health check failed");
    checks.database = { ok: false };
  }

  const allOk = Object.values(checks).every((check) => check.ok);

  return reply.status(allOk ? 200 : 503).send({
    ok: allOk,
    service: "refref-api",
    checks,
  });
}
