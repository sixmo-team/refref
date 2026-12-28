import { configDefaults, defineConfig } from "vitest/config";

// Only the db project needs a PostgreSQL server. Each file creates its own database.
export default defineConfig({
  test: {
    maxWorkers: "25%",
    globals: true,
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
    env: {
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://unit@127.0.0.1:9/unused",
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, "test/**/*.db.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "db",
          include: ["test/**/*.db.test.ts"],
          globalSetup: ["../../packages/coredb/test/test-database-setup.ts"],
        },
      },
    ],
  },
});
