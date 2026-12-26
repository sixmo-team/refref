import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { invitationURL } from "../../lib/partner-entry";

export const Route = createFileRoute("/accept-invitation/$token")({
  beforeLoad: ({ params }) => {
    const href = invitationURL(params.token);
    if (!href) throw notFound();
    throw redirect({ href, replace: true, reloadDocument: true });
  },
});
