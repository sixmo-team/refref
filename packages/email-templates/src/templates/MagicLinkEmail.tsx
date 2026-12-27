import * as React from "react";
import { LinkEmail } from "../components/LinkEmail.js";

export function MagicLinkEmail({ link }: { link: string }) {
  return (
    <LinkEmail
      preview="Sign in to RefRef"
      heading="Sign in to RefRef"
      text="Use this one-time link to sign in to your RefRef account."
      buttonLabel="Sign in"
      link={link}
      notice="If you did not request this link, you can safely ignore this email."
    />
  );
}
