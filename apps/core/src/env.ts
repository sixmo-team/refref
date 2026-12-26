import { authEnvSchema, flag } from "@refref/auth";
import { webhookTransportFromEnv } from "@refref/referral";
import { originSchema } from "@refref/types";
import { logLevels } from "@refref/utils";
import { z } from "zod";
import { readMailProfile, type MailConfig } from "./mail.js";
import { installationId } from "./local-diagnostics.js";

/**
 * Every environment variable that the core process reads: the variables of
 * core and the auth variables of `authEnvSchema` in `@refref/auth`, which
 * `apps/api` also reads.
 */
function envSchema(production: boolean) {
  return z
    .object({
      NODE_ENV: z
        .enum(["development", "test", "production"])
        .default("development"),
      PORT: z.coerce.number().int().min(1).max(65535).default(3004),
      HOST: z.string().default("0.0.0.0"),
      LOG_LEVEL: z.enum(logLevels).default("info"),
      // A scheme check only: postgres.js also accepts multi-host and
      // Unix-socket URLs, which a strict URL parser rejects.
      DATABASE_URL: z
        .string()
        .regex(
          /^postgres(ql)?:\/\//,
          "Expected a postgres:// or postgresql:// URL",
        ),
      // `true` starts the referral worker. Only one core process of a
      // deployment runs the worker; every other core process sets `false`.
      REFERRAL_WORKER_ENABLED: flag("true"),
      REFREF_LOCAL_DIAGNOSTICS: z.enum(["true", "false"]).transform(value => value === "true").optional(),
      REFREF_INSTALLATION_ID: z.string().regex(installationId).optional(),
      PARTNER_ORIGIN: originSchema.optional(),
      CONSOLE_INVITE_PROJECT_ID: z.string().max(200).regex(/^\S+$/).optional(),
      CONSOLE_INVITE_PROGRAM_ID: z.string().max(200).regex(/^\S+$/).optional(),
      // `true` when a reverse proxy is in front of core: the client IP then
      // comes from the forwarding headers (Fastify `trustProxy`).
      TRUST_PROXY: flag("false"),
      WEBHOOK_ALLOWED_ORIGINS: z
        .string()
        .optional()
        .transform((csv) => csv?.split(",").map((s) => s.trim()) ?? []),
      // `true` lets webhooks go to http URLs and private addresses, for
      // local development and tests. Never in production.
      WEBHOOK_ALLOW_PRIVATE_TARGETS: flag("false").refine(
        (allowed) => !(production && allowed),
        { message: "Production refuses webhooks to private addresses" },
      ),
    })
    .and(authEnvSchema(production))
    .refine(env => Boolean(env.CONSOLE_INVITE_PROJECT_ID) === Boolean(env.CONSOLE_INVITE_PROGRAM_ID), {
      path: ["CONSOLE_INVITE_PROGRAM_ID"], message: "Console invite requires an operator project and program",
    })
    .refine(env => !env.CONSOLE_INVITE_PROJECT_ID || (env.PARTNER_ORIGIN &&
      (!production || env.PARTNER_ORIGIN.startsWith("https://"))), {
      path: ["PARTNER_ORIGIN"], message: "Console invite requires an explicit referral origin",
    })
    .refine(env => !env.REFREF_LOCAL_DIAGNOSTICS || env.REFREF_INSTALLATION_ID !== undefined, {
      path: ["REFREF_INSTALLATION_ID"], message: "Local diagnostics require an installation UUID",
    });
}

export type CoreEnv = z.infer<ReturnType<typeof envSchema>> & {
  mail: MailConfig;
};

/**
 * Parses the core environment once at startup. An empty value counts as
 * unset. Throws one message that names each missing or invalid variable and
 * shows no value.
 */
export function parseEnv(source: NodeJS.ProcessEnv): CoreEnv {
  return { ...parseLocalSetupEnv(source), mail: readMailProfile(source) };
}

/** For one-shot bootstrap/demo only. This cannot start an HTTP server. */
export function parseLocalSetupEnv(source: NodeJS.ProcessEnv) {
  const values = Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== ""),
  );
  const production = values.NODE_ENV === "production";
  const result = envSchema(production).safeParse(values);
  if (result.success) {
    webhookTransportFromEnv(
      result.data.WEBHOOK_ALLOWED_ORIGINS,
      result.data.WEBHOOK_ALLOW_PRIVATE_TARGETS,
    );
    return result.data;
  }
  const problems = result.error.issues.map(({ path, message }) => {
    const name = String(path[0]);
    return values[name] === undefined
      ? `- ${name} is missing`
      : `- ${name} is invalid: ${message}`;
  });
  throw new Error(
    [
      `Invalid core environment${production ? " for production" : ""}:`,
      ...problems,
    ].join("\n"),
  );
}
