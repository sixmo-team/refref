import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import type { EmailSender } from "@refref/auth";
import type { CoreEnv } from "./env.js";
import { checkedSender } from "./mail.js";

export function resendSender({ mail }: CoreEnv): EmailSender {
  if (mail.transport !== "resend") throw new Error("Resend is not configured");
  const { address, host, port, from, apiKey } = mail;
  return checkedSender(async (_, { to, subject, html }) => {
    const body = JSON.stringify({ from, to: [to], subject, html });
    // Direct HTTPS, no proxy, DNS, redirects, provider retries or SDK defaults.
    const request = https.request({
      hostname: address,
      port,
      servername: host,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      agent: false,
      method: "POST",
      path: "/emails",
      signal: AbortSignal.timeout(10000),
      headers: {
        host,
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        "user-agent": "RefRef/Core",
      },
    });
    // once() removes its error listener when headers arrive. A deadline
    // during the body must also reject the send, not crash the process.
    request.once("response", (response) => {
      request.once("error", () => response.destroy());
    });
    const replied = once(request, "response");
    request.end(body);
    const [response] = await replied as [IncomingMessage];
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error("Resend rejected message");
    }
    let payload = "";
    for await (const chunk of response.setEncoding("utf8")) {
      payload += chunk;
      if (payload.length > 4096) throw new Error("Invalid Resend response");
    }
    const result = JSON.parse(payload);
    if (typeof result?.id !== "string" || !result.id.trim() || result.error)
      throw new Error("Invalid Resend response");
  });
}
