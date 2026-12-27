import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { authEntry } from "../../lib/partner-entry";

export const Route = createFileRoute("/auth/$path")({
  beforeLoad: ({ params, location }) => {
    const href = authEntry(params.path, location.searchStr, window.location.origin);
    if (!href) throw notFound();
    throw redirect({ href, replace: true, reloadDocument: true });
  },
});
