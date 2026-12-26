import { createFileRoute, notFound } from "@tanstack/react-router";
import { PartnerJoin } from "../../../components/partner/join";
import { PortalSession } from "../../../components/partner/portal-session";

export const Route = createFileRoute("/participant-portal/join/$programId")({
  beforeLoad: ({ params }) => {
    if (!/^[\w-]{1,200}$/.test(params.programId)) throw notFound();
  },
  component: function Join() {
    const { programId } = Route.useParams();
    return <PortalSession join>{userId => (
      <PartnerJoin key={programId} userId={userId} programId={programId} />
    )}</PortalSession>;
  },
});
