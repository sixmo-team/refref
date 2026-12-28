import { createFileRoute, Link } from "@tanstack/react-router";
import { PartnerTerms } from "../../../components/partner/terms";
import { authClient } from "../../../lib/auth-client";
import { partnerClient, usePrivateQuery } from "../../../lib/partner-client";
import { formatPartnerDate, tr } from "../../../lib/partner-language";

export const Route = createFileRoute("/participant-portal/rules/$termsId")({
  component: function Rules() {
    const { termsId } = Route.useParams();
    const { data, error, isPending, isRefetching } = authClient.useSession();
    if (error) return <p role="alert">{tr("Нет доступа", "Access unavailable")}</p>;
    if (isPending || isRefetching) return <p role="status">{tr("Загрузка…", "Loading…")}</p>;
    return <Document key={JSON.stringify([termsId, data?.user.id])} termsId={termsId} userId={data?.user.id} />;
  },
});

// A public document can become private while the browser is open. Do not
// carry its cache from an authorized account to a guest or vice versa.
function Document({ termsId, userId }: { termsId: string; userId?: string }) {
  const query = usePrivateQuery([userId, "rules", termsId],
    ({ signal }) => partnerClient("rules", { termsId }, signal, userId));
  const rules = query.data;
  return <main className="mx-auto max-w-3xl space-y-6 p-6">
    <Link to="/participant-portal" className="text-sm underline">{tr("Кабинет партнёра", "Partner portal")}</Link>
    {query.isFetching || query.isPending ? <p role="status">{tr("Загрузка…", "Loading…")}</p> : !rules || query.isError ? (
      <div role="alert">
        <p>{tr("Правила недоступны.", "Rules unavailable.")}</p>
        <button type="button" className="underline" onClick={() => void query.refetch()}>
          {tr("Повторить", "Retry")}
        </button>
      </div>
    ) : <>
      <h1 className="text-2xl font-semibold">{rules.programName}</h1>
      <p className="text-muted-foreground text-sm">{tr("Опубликовано", "Published")} {formatPartnerDate(rules.publishedAt)}</p>
      <PartnerTerms {...rules} />
    </>}
  </main>;
}
