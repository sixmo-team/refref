import { createFileRoute } from "@tanstack/react-router";
import { PayoutRequests } from "../../../../../components/partner/payout-requests";
import { usePartnerAdmin } from "../../../../../lib/console";
import { tr } from "../../../../../lib/partner-language";

export const Route = createFileRoute("/_app/$workspaceId/_shell/$projectId/payouts")({
  component: function Payouts() {
    const { workspaceId, projectId } = Route.useParams();
    const { userId } = Route.useRouteContext();
    const { checking, allowed } = usePartnerAdmin(workspaceId, userId);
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
