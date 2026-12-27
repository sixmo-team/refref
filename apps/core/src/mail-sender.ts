import type { EmailSender } from "@refref/auth";
import type { CoreEnv } from "./env.js";
import { checkedSender } from "./mail.js";
import { postboxSender } from "./postbox.js";
import { resendSender } from "./resend.js";
import { smtpSender } from "./smtp.js";

export function mailSender(env: CoreEnv, capture?: EmailSender): EmailSender {
  if (env.mail.transport === "capture") {
    if (env.NODE_ENV === "test" && typeof capture === "function") return checkedSender(capture);
  } else if (!capture) {
    switch (env.mail.transport) {
      case "smtp": return smtpSender(env);
      case "postbox": return postboxSender(env);
      case "resend": return resendSender(env);
    }
  }
  throw new Error("Invalid or unauthorized mail configuration");
}
