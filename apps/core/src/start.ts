import { serverEntrypoint } from "@refref/utils";
import { buildApp } from "./app.js";
import { parseEnv } from "./env.js";

export const start = serverEntrypoint(parseEnv, buildApp);
