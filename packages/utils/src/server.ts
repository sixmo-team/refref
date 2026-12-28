import type { FastifyInstance } from "fastify";
import { logCause } from "./logger.js";

/** Keep startup diagnostics separate from unexpected errors, which may contain a DSN. */
export function serverEntrypoint<Env extends { HOST: string; PORT: number }>(
  parseEnv: (source: NodeJS.ProcessEnv) => Env,
  buildApp: (options: { env: Env }) => Promise<FastifyInstance>,
) {
  return async (source: NodeJS.ProcessEnv) => {
    let env: Env;
    try {
      env = parseEnv(source);
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Invalid server environment");
      return process.exit(1);
    }

    let app: FastifyInstance | undefined;
    try {
      app = await buildApp({ env });
      await app.listen({ port: env.PORT, host: env.HOST });
    } catch (error) {
      console.error("Server startup failed", logCause(error));
      if (app) return close(app, 1);
      return process.exit(1);
    }

    // Ignore repeated signals while Fastify drains requests, the worker and its pool.
    let closing = false;
    const stop = (signal: NodeJS.Signals) => {
      if (closing) return;
      closing = true;
      app.log.info(`Received ${signal}, closing the server`);
      void close(app, 0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  };
}

async function close(app: FastifyInstance, status: number) {
  try {
    await app.close();
  } catch (error) {
    console.error("Server shutdown failed", logCause(error));
    status = 1;
  }
  process.exit(status);
}
