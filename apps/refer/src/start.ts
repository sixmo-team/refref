import { logCause } from "@refref/utils";
import { buildApp } from "./app.js";
import { parseEnv, type ReferEnv } from "./env.js";

// Starts the server. A startup error prints no secret and exits with code 1.
export const start = async (source: NodeJS.ProcessEnv) => {
  let env: ReferEnv;
  try {
    env = parseEnv(source);
  } catch (err) {
    // The message names each bad variable and shows no value.
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
  try {
    const app = await buildApp({ env });

    await app.listen({ port: env.PORT, host: env.HOST });

    app.log.info("Server listening");

    // A signal drains the server, which also closes the database connection.
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => {
        app.log.info(`Received ${signal}, closing the server`);
        void app.close().then(() => process.exit(0));
      });
  } catch (err) {
    console.error("Server startup failed", logCause(err));
    process.exit(1);
  }
};
