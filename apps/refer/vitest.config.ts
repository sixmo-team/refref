import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: "25%",
    globals: true,
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
    env: {
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      DATABASE_URL: "postgresql://unit@127.0.0.1:9/unused",
    },
  },
});
