import { useState } from "react";
import { Link } from "@tanstack/react-router";
import type { ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { Button } from "@refref/ui/components/ui/button";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { formatMinor } from "@refref/ui/lib/format";
import { projectHref, useConsoleQuery, useUrlWorkspaceId } from "../../lib/console";
import { formatPartnerDate, partnerMoney, tr } from "../../lib/partner-language";
import { nonCashLabel, type RewardRow } from "../../lib/reward-rows";
import { VoidRewards } from "../rewards/reward-actions";
import { Calculation } from "../rewards/reward-calculation";
import { DirectoryAccess, DirectoryNav, DirectoryTable, linkStyle, ReadState, useDirectory, usePartnerAction, type DirectoryProps } from "./directory";

export function RewardsDirectory(props: DirectoryProps) {
  return <section className="flex-1 space-y-4 overflow-auto p-5 text-sm [overflow-wrap:anywhere]">
    <h1 className="text-xl font-semibold">{tr("Награды", "Rewards")}</h1>
    <DirectoryNav {...props} />
    <DirectoryAccess>{props.search.directory === "partner" ? <PartnerRewards {...props} /> : <CoreRewards {...props} />}</DirectoryAccess>
  </section>;
}

function CoreRewards(props: DirectoryProps) {
  const { projectId, search, userId } = props;
  const workspaceId = useUrlWorkspaceId();
  const view = useDirectory(props, ["createdAt", "benefitKind", "amount", "currency", "fulfillmentStatus"] as const,
    { benefitKind: "Benefit kind", fulfillmentStatus: "Fulfillment status", currency: "Currency", programId: "Program ID" },
    "rewards", [["Reward"], ["Program", "programId"], ["Beneficiary"], ["Benefit", "benefitKind"], ["Earned"], ["Net"],
      ["Delivery", "fulfillmentStatus"], ["Created"]]);
  const rows = useConsoleQuery("rewards.directory", view.input, projectId, { expectedUserId: userId });
  const detail = useConsoleQuery("rewards.getById", { id: search.detail ?? "" }, projectId,
    { enabled: !!search.detail, expectedUserId: userId });
  return <>
    {view.controls}
    {search.detail && <div className="space-y-2">
      <Button variant="outline" size="sm" onClick={() => view.detail()}>Close detail</Button>
      <ReadState query={detail} />
      {detail.data && !detail.error && <CoreReward key={detail.data.id} projectId={projectId} reward={detail.data} />}
    </div>}
    <DirectoryTable query={rows} pager={view.pager} columns={view.columns}
      cells={row => [<button className={linkStyle} onClick={() => view.detail(row.id)}>{row.id}</button>,
        <Link className={linkStyle} to={projectHref(workspaceId, projectId, `programs/${encodeURIComponent(row.programId)}`)}>{row.programId}</Link>,
        <Link className={linkStyle} to="/$workspaceId/$projectId/participants/$id" params={{ workspaceId, projectId, id: row.beneficiaryParticipantId }}>{row.beneficiaryParticipantId}</Link>,
        row.benefitKind, row.amountMinor !== null && row.currency ? `${formatMinor(row.amountMinor, row.currency, row.currencyExponent ?? 2)} ${row.currency}` : nonCashLabel(row),
        row.netAmountMinor !== null && row.currency ? formatMinor(row.netAmountMinor, row.currency, row.currencyExponent ?? 2) : null,
        row.void ? `Voided · ${row.fulfillmentStatus}` : row.fulfillmentStatus, formatPartnerDate(row.createdAt)]} />
  </>;
}

function CoreReward({ projectId, reward }: { projectId: string; reward: ConsoleResponse<"rewards.getById"> }) {
  const { history } = reward;
  const canAct = useIsWorkspaceAdmin() === true && !!history;
  const [voiding, setVoiding] = useState(false);
  const row: RewardRow = { reward, programName: reward.programId, programKind: undefined, beneficiary: undefined,
    subject: undefined, purchase: history?.purchase ?? undefined,
    adjustments: history?.adjustments ?? [], adjustmentsComplete: history?.adjustmentsComplete ?? false };
  return <>
    <p>{reward.id} · {reward.beneficiaryParticipantId} · {reward.programId}</p>
    <Calculation projectId={projectId} row={row} allowanceUsed={undefined} canFulfill={canAct}
      onVoid={canAct && !reward.void ? () => setVoiding(true) : undefined} />
    {canAct && voiding && <VoidRewards projectId={projectId} targets={[row]} onDone={() => setVoiding(false)}
      onCancel={() => setVoiding(false)} onPartial={remaining => setVoiding(remaining.length > 0)} />}
  </>;
}

type Commission = ConsoleResponse<"partner.reward">;
function PartnerRewards(props: DirectoryProps) {
  const { projectId, userId, search } = props;
  const workspaceId = useUrlWorkspaceId();
  const admin = useIsWorkspaceAdmin() === true;
  const view = useDirectory(props, ["createdAt", "rewardType", "amount", "currency", "status", "disbursedAt"] as const, {
    rewardType: tr("Тип награды", "Reward type"), status: tr("Статус", "Status"), currency: tr("Валюта", "Currency"),
    programId: "Program ID", participantId: "Participant ID", eventId: "Event ID",
  }, "partner.rewards", [[tr("Награда", "Reward")], [tr("Программа", "Program"), "programId"],
    [tr("Получатель", "Recipient"), "participantId"], [tr("Правило", "Rule")], [tr("Событие", "Event"), "eventId"],
    [tr("Начислено", "Original")], [tr("Поправка", "Adjustment")], [tr("Итого", "Net")],
    [tr("Статус", "Status"), "status"], [tr("Создано", "Created")], [tr("Выдано", "Disbursed")]]);
  const group = search.filters?.group;
  const rows = useConsoleQuery("partner.rewards", { ...view.input, group: group === "exact" || group === "noCurrency" ? group : undefined },
    projectId, { expectedUserId: userId });
  const detail = useConsoleQuery("partner.reward", { id: search.detail ?? "" }, projectId,
    { enabled: !!search.detail, expectedUserId: userId });
  const row = detail.data;
  const payouts = admin && <Link className={linkStyle} to={projectHref(workspaceId, projectId, "payouts")}>{tr("Выплаты", "Payouts")}</Link>;
  function recipient(item: Commission) {
    return <Link className={linkStyle} to="/$workspaceId/$projectId/participants/$id" params={{ workspaceId, projectId, id: item.participantId }}
      search={{ tab: "partner" }}>{item.participantName || item.participantEmail || item.participantExternalId || item.participantId}
      {item.participantName && item.participantEmail && <> · {item.participantEmail}</>}
      {(item.participantName || item.participantEmail) && item.participantExternalId && <> · {item.participantExternalId}</>}
    </Link>;
  }
  function source(item: Commission) {
    return <Link className={linkStyle} to="/$workspaceId/$projectId/partners/$programId" params={{ workspaceId, projectId, programId: item.programId }}>{item.programName}</Link>;
  }
  function cause(item: Commission) {
    return item.eventId && <Link className={linkStyle} to="/$workspaceId/$projectId/developers" params={{ workspaceId, projectId }}
      search={{ tab: "events", directory: "partner", detail: item.eventId }}>{item.eventType ?? tr("Событие", "Event")} · {item.eventId}</Link>;
  }
  return <>
    {view.controls}
    {group === "noCurrency" && <p>{tr("Только записи без валюты", "Only entries with no currency")}</p>}
    {search.detail && <section className="space-y-2 border-y py-3">
      <Button variant="outline" size="sm" onClick={() => view.detail()}>{tr("Закрыть", "Close detail")}</Button>
      <ReadState query={detail} />
      {row && !detail.error && <>
        <h3 className="font-semibold">{row.id} · {row.rewardType} · {row.status}</h3>
        <p>{source(row)} · {recipient(row)} · {formatPartnerDate(row.createdAt)}</p>
        <p>{tr("Правило", "Rule")}: {row.ruleName ?? row.ruleId ?? "—"} · {cause(row)}</p>
        <p>{tr("Исходная сумма", "Original")}: {partnerMoney(row.amountMinor, row.currency)} · {tr("Поправка", "Adjustment")}: {partnerMoney(row.adjustedMinor, row.currency)} · <strong>{tr("Итого", "Net")}: {partnerMoney(row.netMinor, row.currency)}</strong></p>
        {row.metadata && <p>{tr("Купон", "Coupon")}: <code>{row.metadata.couponCode}</code>
          {row.metadata.validUntil && <> · {tr("Действует до", "Valid until")}: {row.metadata.validUntil.length === 10
            ? row.metadata.validUntil : formatPartnerDate(new Date(row.metadata.validUntil))}</>}
          {row.metadata.minPurchaseAmount !== undefined && <> · {tr("Минимальная покупка", "Minimum purchase")}: {row.metadata.minPurchaseAmount}</>}
        </p>}
        {row.disbursedAt && <p>{tr("Выдано", "Disbursed")}: {formatPartnerDate(row.disbursedAt)}</p>}
        {row.payoutManaged && payouts}
        {admin && !row.disbursedAt && row.status !== "disbursed" && <Decision key={row.id} {...props} row={row} />}
      </>}
    </section>}
    <DirectoryTable query={rows} pager={view.pager} columns={view.columns}
      cells={item => [<><button className={linkStyle} onClick={() => view.detail(item.id)}>{item.id}</button><div>{item.rewardType}</div></>,
        source(item), recipient(item), item.ruleName ?? item.ruleId, cause(item), partnerMoney(item.amountMinor, item.currency),
        partnerMoney(item.adjustedMinor, item.currency), partnerMoney(item.netMinor, item.currency),
        <>{item.status}<div>{item.payoutManaged && payouts}</div></>, formatPartnerDate(item.createdAt), item.disbursedAt && formatPartnerDate(item.disbursedAt)]} />
  </>;
}

function Decision(props: DirectoryProps & { row: Commission }) {
  const action = usePartnerAction(props);
  const { id, status, payoutManaged, legacyDelivery, currency, netMinor } = props.row;
  return <div className="space-y-2">
    <p>{tr("Одобрение не означает выдачу.", "Approval does not record payment.")}</p>
    <div className="flex flex-wrap gap-2">
      {([["approved", tr("Одобрить", "Approve")], ["rejected", tr("Отклонить", "Reject")],
        ["pending_disbursal", tr("Оставить в ожидании", "Set pending")]] as const).map(([next, label]) =>
        status !== next && <Button key={next} size="sm" variant="outline" disabled={action.busy}
          onClick={() => void action.run("partner.commissionDecision", { id, status: next })}>{label}</Button>)}
      {status === "approved" && !payoutManaged && legacyDelivery && <Button size="sm" disabled={action.busy} onClick={() => {
        if (window.confirm(`${tr("Подтверждаете фактическую выдачу", "Confirm actual delivery of")} ${partnerMoney(netMinor, currency)} (${id})?`))
          void action.run("partner.commissionDisburse", { id });
      }}>{tr("Отметить выдачу", "Mark disbursed")}</Button>}
    </div>
    {action.notice}
  </div>;
}
