import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { maxWorkers: "25%", environment: "node", testTimeout: 30000 },
});
