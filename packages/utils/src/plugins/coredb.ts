import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { createDb, type DBType } from "@refref/coredb";
import { databaseRunner, type DatabaseRunner } from "@refref/coredb/effect";

declare module "fastify" {
  interface FastifyInstance {
    db: DBType;
  }
  interface FastifyRequest {
    db: DBType;
    runService: DatabaseRunner;
  }
}

type DatabaseOptions = { db: DBType } | { databaseUrl: string };

const coredbPlugin: FastifyPluginAsync<DatabaseOptions> = async (fastify, options) => {
  const db = "db" in options ? options.db : createDb(options.databaseUrl);
  if (!("db" in options)) {
    fastify.addHook("onClose", async () => db.$client.end({ timeout: 5 }));
  }
  fastify.decorate("db", db);
  fastify.decorateRequest("db", { getter: () => db });
  fastify.decorateRequest("runService", databaseRunner(db));

  fastify.log.info("Database connection initialized");
};

export default fp(coredbPlugin, {
  name: "coredb-plugin",
});
