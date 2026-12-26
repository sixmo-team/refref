import { Agent } from "node:https";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import type * as SES from "@aws-sdk/client-sesv2";
import type { EmailSender } from "@refref/auth";
import type { CoreEnv } from "./env.js";
import { checkedSender, readMailReply } from "./mail.js";

export function postboxSender({ mail }: CoreEnv): EmailSender {
  if (mail.transport !== "postbox") throw new Error("Postbox is not configured");
  const { SESv2Client, SendEmailCommand } = createRequire(import.meta.url)(
    "@aws-sdk/client-sesv2",
  ) as typeof SES;
  const { host, address, from, credentials } = mail;
  const family = isIP(address);
  const client = new SESv2Client({
    endpoint: `https://${host}`,
    region: "ru-central1",
    credentials,
    authSchemePreference: ["sigv4"],
    sigv4aSigningRegionSet: ["ru-central1"],
    userAgentAppId: "RefRef-Core",
    streamCollector: readMailReply,
    maxAttempts: 1,
    defaultsMode: "standard",
    retryMode: "standard",
    useFipsEndpoint: false,
    useDualstackEndpoint: false,
    requestHandler: {
      connectionTimeout: 5000,
      requestTimeout: 10000,
      throwOnRequestTimeout: true,
      httpsAgent: new Agent({
        family,
        servername: host,
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        lookup(name, _options, callback) {
          if (name !== host) return callback(new Error("Unexpected destination"), "", 0);
          callback(null, address, family);
        },
      }),
    },
  });
  return checkedSender(async (_, { to, subject, html }) => {
    const result = await client.send(new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: "UTF-8" },
          Body: { Html: { Data: html, Charset: "UTF-8" } },
        },
      },
    }), { abortSignal: AbortSignal.timeout(10000) });
    if (typeof result.MessageId !== "string" || !result.MessageId.trim())
      throw new Error("Postbox rejected message");
  });
}
