/**
 * An email that RefRef sends: one recipient, a subject, the rendered HTML,
 * and the action link that the HTML contains, such as the link of an email
 * verification, a password reset, or an invitation.
 */
export type Email = {
  to: string;
  subject: string;
  html: string;
  link: string;
};

/** The sender rejects on failure. Never log the message or provider error. */
export type EmailSender = (kind: string, email: Email) => Promise<void>;

/** One lifetime per auth instance. Track rendering too, including sync throws. */
export function mailTasks(send: EmailSender, report: (message: string) => void) {
  if (typeof send !== "function") throw new Error("Email sender required");
  const pending = new Set<Promise<void>>();
  function handler(task: Promise<unknown>) {
    const settled = task.then(
      () => undefined,
      () => report("Email delivery failed"),
    ).finally(() => pending.delete(settled));
    pending.add(settled);
  }
  function enqueue(
    kind: string,
    to: string,
    subject: string,
    link: string,
    render: (link: string) => Promise<string>,
  ) {
    handler(Promise.resolve().then(async () => {
      const html = await render(link);
      await send(kind, { to, subject, html, link });
    }));
  }
  async function drainMail() {
    // A Better Auth task can enqueue another task while we drain.
    while (pending.size) await Promise.all(pending);
  }
  return { handler, enqueue, drainMail };
}

/**
 * A name that a user chose, such as a Workspace name, for a mail subject or
 * text: no control characters (a line break could start a header), single
 * spaces, and at most 60 characters, so that a long name cannot fill the
 * subject with text of its own.
 */
export function mailName(name: string): string {
  const clean = name
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
}
