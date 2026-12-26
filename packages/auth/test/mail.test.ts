import { describe, expect, it } from "vitest";
import {
  renderEmailVerificationEmail,
  renderInvitationEmail,
  renderMagicLinkEmail,
  renderPasswordResetEmail,
} from "@refref/email-templates";
import { mailName } from "../src/mail.js";

describe("mailName", () => {
  it("removes line breaks and control characters, and joins spaces", () => {
    expect(mailName("Acme\r\nBcc: x@evil.test\t Inc ")).toBe(
      "Acme Bcc: x@evil.test Inc",
    );
  });

  it("keeps a name of 60 characters and shortens a longer one", () => {
    const sixty = "a".repeat(60);
    expect(mailName(sixty)).toBe(sixty);
    expect(mailName(`${sixty}b`)).toBe(`${"a".repeat(59)}…`);
  });
});

describe("authentication mail privacy", () => {
  const link = "https://auth.example.test/action?token=private&callbackURL=%2F";
  it.each([
    ["verification", renderEmailVerificationEmail],
    ["reset", renderPasswordResetEmail],
    ["magic", renderMagicLinkEmail],
    ["invitation", (inviteLink: string) => renderInvitationEmail({
      inviteLink, workspaceName: "Team", role: "member",
    })],
  ] as const)("keeps the escaped %s action without passive remote resources", async (_, render) => {
    const html = await render(link);
    expect(html).toContain(`href="${link.replaceAll("&", "&amp;")}"`);
    expect(html).not.toMatch(/<(?:img|link|script|iframe|source)\b[^>]*(?:src|href)=|url\s*\(|@import/i);
  });
});
