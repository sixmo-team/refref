import { randomUUID } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

// The P02 worker starts the selected stand, provisions the test CA and
// Chromium, and owns the temporary output directory. Never attach to a port
// discovered on the developer's host or load credentials from .env files.
export default defineConfig({
  testDir: "./sanity/tests",
  outputDir: `/tmp/refref-e2e-${randomUUID()}`,
  forbidOnly: true,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  reporter: "dot",
  use: {
    serviceWorkers: "block",
    trace: "off",
    video: "off",
    screenshot: "off",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    launchOptions: {
      executablePath: "/opt/refref/bin/chromium",
      chromiumSandbox: true,
      env: { PATH: "/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8" },
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
