import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { useConsoleMutation, useConsoleQuery, useUrlWorkspaceId } from "../../lib/console";

// Only load the current page after a conflict. The service rechecks every
// dependency inside the transaction, including links on other pages.
export function ProjectLinkDestinations({ projectId, issues }: {
  projectId: string;
  issues: { path: string; message: string }[];
}) {
  const workspaceId = useUrlWorkspaceId();
  const admin = useIsWorkspaceAdmin();
  const [offset, setOffset] = useState(0);
  const dependencies = issues.filter(issue => issue.path === "url");
  const classic = dependencies.some(issue => issue.message.startsWith("Classic "));
  const links = useConsoleQuery("links.getAll", { offset }, projectId, { enabled: admin === true && !classic });
  const change = useConsoleMutation("links.update", {
    projectId, invalidates: ["links.getAll"],
  });
  const pageSize = 50;
  return (
    <section className="grid gap-3 rounded-xl border p-5 text-sm" aria-label="Website dependencies">
      <h3 className="font-medium">Review link destinations</h3>
      {dependencies.map(issue => <p key={issue.message} role="alert">{issue.message}</p>)}
      {classic ? <p>The Classic program or vanity link needs an approved landing origin that remains available after removal. Ask its operator to update the Classic settings.</p>
        : admin !== true ? <p>Ask a Workspace owner or admin to update the links and Program landing pages.</p> : <>
        <p>Set a landing page in <Link className="underline" to="/$workspaceId/$projectId/programs" params={{ workspaceId, projectId }}>
          Programs
        </Link> for codes that need this website. Move any destinations that still use it, then retry removal.</p>
        {links.isLoading && <p role="status">Loading links…</p>}
        {links.isError && <Button type="button" variant="outline" onClick={() => void links.refetch()}>Retry loading links</Button>}
        {!links.isError && links.data?.map(link => (
          <form key={link.id} className="grid gap-2 border-t pt-3" onSubmit={event => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get("destination");
            if (typeof value === "string") change.mutate({ linkId: link.id, destinationUrl: value.trim() || null });
          }}>
            <Link className="underline" to="/$workspaceId/$projectId/programs/$id" params={{ workspaceId, projectId, id: link.programId }} search={{ tab: "settings" }}>
              {link.programName} · Settings
            </Link>
            <div className="flex gap-2">
              <Input key={link.destinationUrl ?? ""} type="url" name="destination" aria-label={`Destination of ${link.slug}`}
                defaultValue={link.destinationUrl ?? ""} placeholder="Use the program landing page" />
              <Button type="submit" variant="outline" disabled={change.isPending}>Update /{link.slug}</Button>
            </div>
            {change.variables?.linkId === link.id && change.isError && <p role="alert">{change.error.message}</p>}
            {change.variables?.linkId === link.id && change.isSuccess && <p role="status">Destination saved.</p>}
          </form>
        ))}
        {(offset > 0 || links.data?.length === pageSize) && <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={!offset || links.isFetching} onClick={() => setOffset(offset - pageSize)}>Previous links</Button>
          <Button type="button" variant="outline" disabled={links.isFetching || links.data?.length !== pageSize} onClick={() => setOffset(offset + pageSize)}>Next links</Button>
        </div>}
      </>}
    </section>
  );
}
