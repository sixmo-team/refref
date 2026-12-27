import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import type { PortalResponse } from "@refref/api-contracts/apps/v1";
import { formatPartnerDate, tr } from "../../lib/partner-language";
import { PartnerCodeForm, PortalRead, usePortalChange } from "./codes";
import { PartnerTerms } from "./terms";

type Invitation = Extract<PortalResponse<"participation">, { state: "join" }>;

export function PartnerJoin({ userId, programId }: { userId: string; programId: string }) {
  const input = useMemo(() => ({ programId }), [programId]);
  const [submittedCode, setSubmittedCode] = useState<string>();
  return (
    <div className="mx-auto max-w-2xl space-y-5 text-sm">
      <PortalRead userId={userId} operation="participation" input={input}>{(participation, reload) => {
        if (participation.programId !== programId || (participation.state === "join" &&
          (participation.rules.programId !== programId || participation.rules.projectId !== participation.projectId)))
          return <p role="alert">{tr("Программа недоступна.", "Program unavailable.")}</p>;
        if (participation.state === "joined") return <>
          <h1 className="text-xl font-semibold">{participation.programName}</h1>
          <p role="status">{tr("Новых правил для принятия нет. Вы уже участвуете в программе.",
            "No new rules to accept. You are already enrolled in this program.")}</p>
          <Link className="block underline" to="/participant-portal" search={{ productId: participation.projectId }}>
            {tr("Коды и принятые правила проекта", "View project codes and accepted rules")}
          </Link>
        </>;
        return <JoinFields key={participation.rules.termsId} userId={userId} invitation={participation}
          initial={submittedCode ?? participation.suggestedCode ?? ""} refresh={reload}
          onSubmit={setSubmittedCode}
          onConflict={() => reload(tr("Условия изменились или код занят. Проверьте правила и код перед повторной отправкой.",
            "Terms changed or the code was taken. Review the rules and code before submitting again."))} />;
      }}</PortalRead>
      <Link to="/participant-portal" className="inline-block underline">{tr("Мой кабинет RefRef", "My RefRef dashboard")}</Link>
    </div>
  );
}

function JoinFields({ userId, invitation, initial, refresh, onSubmit, onConflict }: {
  userId: string;
  invitation: Invitation;
  initial: string;
  refresh: () => void;
  onSubmit: (code: string) => void;
  onConflict: () => void;
}) {
  const { programId, projectId, programName, codes, rules } = invitation;
  const navigate = useNavigate();
  const change = usePortalChange(userId, () => {
    void navigate({ to: "/participant-portal", search: { productId: projectId }, replace: true });
  }, onConflict);
  return <>
    <h1 className="break-words text-2xl font-semibold">{programName}</h1>
    <p>{tr("Для участия достаточно подтверждённого аккаунта RefRef. Покупать тариф или вступать в организацию продавца не нужно.",
      "Use your verified RefRef account. You do not need to buy a plan or join the seller’s workspace.")}</p>
    <Link className="inline-block underline" to="/participant-portal/rules/$termsId" params={{ termsId: rules.termsId }}
      target="_blank" rel="noopener noreferrer">
      {tr("Редакция правил", "Rules edition")} {rules.version} ({formatPartnerDate(rules.publishedAt)})
      <span className="sr-only">{tr(" (в новой вкладке)", " (opens in a new tab)")}</span>
    </Link>
    <PartnerTerms {...rules} />
    <p className="text-muted-foreground">{tr(
      "Возмездное участие — для подходящих плательщиков НПД, ИП и организаций в рамках их деятельности. Проверьте в правилах требования к участникам, условия выплат и налоговые обязанности. Для новой редакции нужно отдельное согласие.",
      "Paid participation is for eligible self-employed people, sole proprietors and organizations acting in a business capacity. Check the rules for eligibility, payout terms and tax obligations. Each new edition requires separate consent.",
    )}</p>
    <PartnerCodeForm userId={userId} programId={programId} initial={initial} existing={codes[0]?.code}
      termsId={rules.termsId} pending={change.pending} refresh={refresh}
      submit={code => {
        // A new suggestion after a race must not silently replace the chosen code.
        onSubmit(code);
        void change.save("join", { programId, termsId: rules.termsId, acceptRules: true, code });
      }} />
    {change.error && <p role="alert">{change.error}</p>}
  </>;
}
