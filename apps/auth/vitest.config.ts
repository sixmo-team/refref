import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// DOM tests opt in to jsdom per file. No router generation or Tailwind.
export default defineConfig({
  plugins: [react()],
  test: { maxWorkers: "25%", environment: "node" },
});
