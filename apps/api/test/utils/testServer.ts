import type { DBType } from "@refref/coredb";
import { makeDb } from "./fixtures.js";
import { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { parseEnv } from "../../src/env.js";

let testServer: FastifyInstance | null = null;

export async function startTestServer(): Promise<{
  server: FastifyInstance;
  url: string;
}> {
  if (testServer) {
    throw new Error("Test server is already running");
  }

  testServer = await buildApp({
    env: parseEnv(process.env),
    db: makeDb() as unknown as DBType,
  });

  // Port 0 lets the operating system choose a free port.
  const url = await testServer.listen({ port: 0, host: "127.0.0.1" });

  return { server: testServer, url };
}

export async function stopTestServer(): Promise<void> {
  if (testServer) {
    await testServer.close();
    testServer = null;
  }
}
