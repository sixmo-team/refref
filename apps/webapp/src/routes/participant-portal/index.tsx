import { createFileRoute } from "@tanstack/react-router";
import { PartnerDashboard } from "../../components/partner/codes";
import { PortalSession } from "../../components/partner/portal-session";
import { Wallet } from "../../components/partner/wallet";

export const Route = createFileRoute("/participant-portal/")({
  validateSearch: (search): { productId?: string } => ({
    productId: typeof search.productId === "string" ? search.productId : undefined,
  }),
  component: function Portal() {
    const { productId } = Route.useSearch();
    return <PortalSession>{userId => (
      <PartnerDashboard key={productId} userId={userId} productId={productId}>
        {projectId => <Wallet key={`wallet:${projectId}`} userId={userId} projectId={projectId} />}
      </PartnerDashboard>
    )}</PortalSession>;
  },
});
