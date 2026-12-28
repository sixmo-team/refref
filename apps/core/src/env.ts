import { authEnvSchema } from "@refref/auth";
import { webhookEnvSchema } from "@refref/referral";
import { envFlag, parseServerEnv, serverEnvFields } from "@refref/types";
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
      ...serverEnvFields(3004),
      REFERRAL_WORKER_ENABLED: envFlag.default(true),
      REFREF_LOCAL_DIAGNOSTICS: envFlag.optional(),
      REFREF_INSTALLATION_ID: z.string().regex(installationId).optional(),
      CONSOLE_INVITE_PROJECT_ID: z.string().max(200).regex(/^\S+$/).optional(),
      CONSOLE_INVITE_PROGRAM_ID: z.string().max(200).regex(/^\S+$/).optional(),
      TRUST_PROXY: envFlag.default(false),
    })
    .and(webhookEnvSchema(production))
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
  const production = source.NODE_ENV === "production";
  return parseServerEnv(`core environment${production ? " for production" : ""}`, source, envSchema(production));
}
