import type { Config } from "drizzle-kit";

// Generation is offline. Only the locked migration runner selects a database.
export default {
  schema: ["./src/partner-schema.ts", "./src/settlement-schema.ts"],
  schemaFilter: ["partner"],
  out: "./partner-drizzle",
  dialect: "postgresql",
} satisfies Config;
