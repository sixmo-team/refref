import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import { PartnerAdmission } from "../../../../../../components/partner/admission";
import { PartnerEditor } from "../../../../../../components/programs/partner-editor";
import { PartnerBreakdown, PartnerRules } from "../../../../../../components/partner/rules";
import { authClient } from "../../../../../../lib/auth-client";
import { useConsoleQuery } from "../../../../../../lib/console";
import { tr } from "../../../../../../lib/partner-language";

export const Route = createFileRoute(
  "/_app/$workspaceId/_shell/$projectId/partners/$programId",
)({
  component: function PartnerProgramPage() {
    const { workspaceId, projectId, programId } = Route.useParams();
    const { userId } = Route.useRouteContext();
    return (
      <div className="flex-1 overflow-auto p-5">
        <div className="mx-auto max-w-3xl space-y-5 text-sm [overflow-wrap:anywhere]">
          <nav className="text-muted-foreground flex flex-wrap justify-between gap-3 underline underline-offset-4">
            <Link to="/$workspaceId/$projectId/programs" params={{ workspaceId, projectId }}>
              {tr("К программам", "Back to programs")}
            </Link>
            <Link to="/$workspaceId/$projectId/analytics" params={{ workspaceId, projectId }}
              search={{ source: "partner", partnerProgramId: programId }}>{tr("Аналитика", "Analytics")}</Link>
          </nav>
          <div className="space-y-5" key={JSON.stringify([userId, workspaceId, projectId, programId])}>
            <PartnerEditor userId={userId} projectId={projectId} programId={programId} />
            <PartnerRules userId={userId} projectId={projectId} programId={programId} />
            <PartnerBreakdown userId={userId} projectId={projectId} programId={programId} />
            <AdminAccess userId={userId} workspaceId={workspaceId} projectId={projectId} programId={programId} />
          </div>
        </div>
      </div>
    );
  },
});

function AdminAccess({ userId, workspaceId, projectId, programId }: {
  userId: string; workspaceId: string; projectId: string; programId: string;
}) {
  const client = useQueryClient();
  const session = authClient.useSession();
  const [denied, setDenied] = useState(false);
  const signedIn = !session.error && session.data?.user.id === userId && session.data.user.emailVerified;
  // Observe the Console role key, including failed rechecks that can retain
  // the old role in data. Never take a cached admin role as a fresh grant.
  const role = useQuery({
    queryKey: ["workspace-role", workspaceId],
    queryFn: ({ signal }) => authClient.organization.getActiveMemberRole({
      query: { organizationId: workspaceId }, fetchOptions: { throw: true, signal },
    }),
    enabled: signedIn, retry: false, staleTime: 0, refetchOnMount: "always",
  });
  const allowed = role.isFetchedAfterMount && !role.error && (role.data?.role === "admin" || role.data?.role === "owner");
  const project = useConsoleQuery("project.get", {}, projectId, { expectedUserId: userId, enabled: signedIn && allowed });
  if (role.isSuccess && role.data?.role === "member") return null;
  const checking = session.isPending || session.isRefetching || role.isFetching || project.isFetching;
  if (!signedIn || !allowed || denied || project.error || project.data?.id !== projectId || project.data.workspaceId !== workspaceId) {
    if (checking) return <p role="status">{tr("Проверяем доступ…", "Checking access…")}</p>;
    return <section className="space-y-3" role="alert">
      <p>{tr("Доступ не подтверждён. Управлять подключением могут только владелец и администратор организации.",
        "Access not verified. Only workspace owners and admins can manage enrollment.")}</p>
      <Button variant="outline" onClick={async () => {
        if (!signedIn) { await session.refetch(); return; }
        if (project.error) await project.refetch();
        if ((await role.refetch()).isSuccess) setDenied(false);
      }}>{tr("Проверить доступ", "Check access")}</Button>
    </section>;
  }
  return <PartnerAdmission projectId={projectId} programId={programId} userId={userId}
    live={project.data.environment === "live"} checking={checking} onDenied={() => {
      setDenied(true);
      client.removeQueries({ queryKey: ["console", workspaceId, "partner.settings"] });
      client.removeQueries({ queryKey: ["console", workspaceId, "partner.list"] });
    }} />;
}
