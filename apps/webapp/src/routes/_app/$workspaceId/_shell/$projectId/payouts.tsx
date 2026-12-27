import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { isWorkspaceAdmin } from "@refref/types";
import { PayoutRequests } from "../../../../../components/partner/payout-requests";
import { authClient } from "../../../../../lib/auth-client";
import { tr } from "../../../../../lib/partner-language";

export const Route = createFileRoute("/_app/$workspaceId/_shell/$projectId/payouts")({
  component: function Payouts() {
    const { workspaceId, projectId } = Route.useParams();
    const { userId } = Route.useRouteContext();
    const session = authClient.useSession();
    const signedIn = !session.error && session.data?.user.id === userId && session.data.user.emailVerified;
    const role = useQuery({
      queryKey: ["workspace-role", workspaceId],
      queryFn: ({ signal }) => authClient.organization.getActiveMemberRole({
        query: { organizationId: workspaceId }, fetchOptions: { throw: true, signal },
      }),
      enabled: signedIn, retry: false, staleTime: 0, refetchOnMount: "always",
    });
    const checking = session.isPending || session.isRefetching || role.isFetching;
    const allowed = signedIn && role.isFetchedAfterMount && !role.error && isWorkspaceAdmin(role.data?.role);
    return <main className="flex-1 overflow-auto p-5 text-sm">
      <div className="mx-auto max-w-4xl space-y-4">
        <h1 className="text-xl font-semibold">{tr("Выплаты партнёрам", "Partner payouts")}</h1>
        {checking ? <p role="status">{tr("Проверяем доступ…", "Checking access…")}</p>
          : !allowed ? <p role="alert">{tr("Нужны права владельца или администратора организации.", "A workspace owner or administrator is required.")}</p>
          : <PayoutRequests key={JSON.stringify([workspaceId, projectId, userId])} {...{ workspaceId, projectId, userId }} />}
      </div>
    </main>;
  },
});
