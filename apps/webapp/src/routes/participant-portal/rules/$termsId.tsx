import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import type { PortalResponse } from "@refref/api-contracts/apps/v1";
import { PartnerTerms } from "../../../components/partner/terms";
import { authClient } from "../../../lib/auth-client";
import { partnerClient } from "../../../lib/partner-client";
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
  const [rules, setRules] = useState<PortalResponse<"rules"> | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void partnerClient("rules", { termsId }, controller.signal, userId).then(
      result => { if (!controller.signal.aborted) setRules(result); },
      () => { if (!controller.signal.aborted) setRules(null); },
    );
    return () => controller.abort();
  }, [termsId, userId, attempt]);
  return <main className="mx-auto max-w-3xl space-y-6 p-6">
    <Link to="/participant-portal" className="text-sm underline">{tr("Кабинет партнёра", "Partner portal")}</Link>
    {rules === undefined ? <p role="status">{tr("Загрузка…", "Loading…")}</p> : rules === null ? (
      <div role="alert">
        <p>{tr("Правила недоступны.", "Rules unavailable.")}</p>
        <button type="button" className="underline" onClick={() => { setRules(undefined); setAttempt(n => n + 1); }}>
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
