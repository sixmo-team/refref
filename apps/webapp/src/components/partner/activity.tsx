import { useState } from "react";
import { Link } from "@tanstack/react-router";
import type { ConsoleRequest, ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { Button } from "@refref/ui/components/ui/button";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { formText } from "@refref/ui/lib/utils";
import { useConsoleQuery, useUrlWorkspaceId } from "../../lib/console";
import { formatPartnerAmount, formatPartnerDate, tr } from "../../lib/partner-language";
import { EventDetail } from "../developers/event-log";
import { DirectoryAccess, DirectoryNav, DirectoryTable, inputStyle, linkStyle, ReadState, useDirectory, usePartnerAction, type DirectoryProps } from "./directory";

type Activity = ConsoleResponse<"partner.activity">["rows"][number];

export function ActivityDirectory(props: DirectoryProps) {
  return <section className="space-y-4 text-sm [overflow-wrap:anywhere]">
    <DirectoryNav {...props} />
    <DirectoryAccess>{props.search.directory === "partner" ? <PartnerActivity {...props} /> : <CoreActivity {...props} />}</DirectoryAccess>
  </section>;
}

function CoreActivity(props: DirectoryProps) {
  const { projectId, search, userId } = props;
  const workspaceId = useUrlWorkspaceId();
  const view = useDirectory(props, ["createdAt", "type", "processingState", "sourceEventId"] as const,
    { search: tr("Тип, статус, ID источника или email", "Type, processing state, source event ID or email") },
    "events", [["Source event ID"], ["Type"], ["Participant"], ["Processing state"], ["Created"]]);
  const rows = useConsoleQuery("events.directory", view.input, projectId, { expectedUserId: userId });
  const detail = useConsoleQuery("events.getById", { id: search.detail ?? "" }, projectId, { enabled: !!search.detail, expectedUserId: userId });
  return <>
    {view.controls}
    {search.detail && <div className="space-y-2 border-y py-3">
      <Button variant="outline" size="sm" onClick={() => view.detail()}>{tr("Закрыть", "Close detail")}</Button>
      <ReadState query={detail} />
      {detail.data && !detail.error && <EventDetail projectId={projectId} event={detail.data} nameOf={id => {
        const person = rows.data?.rows.find(row => row.participantId === id);
        return person?.participantName ?? person?.participantEmail ?? id;
      }} actor={detail.data.actorParticipantId ? { id: detail.data.actorParticipantId } : undefined} />}
    </div>}
    <DirectoryTable query={rows} pager={view.pager} columns={view.columns}
      cells={row => [<button className={linkStyle} onClick={() => view.detail(row.id)}>{row.sourceEventId}</button>, row.type,
        <Link className={linkStyle} to="/$workspaceId/$projectId/participants/$id" params={{ workspaceId, projectId, id: row.participantId }}>
          {row.participantName ?? row.participantEmail ?? row.participantExternalId ?? row.participantId}</Link>,
        row.processingState, formatPartnerDate(row.createdAt)]} />
  </>;
}

function Order({ row }: { row: Activity }) {
  const { orderAmount, orderAmountMinor, currency } = row;
  return <div>{row.orderId ?? "—"}
    {row.codeValue && <div>{tr("Код", "Code")}: <code>{row.codeValue}</code></div>}
    {orderAmount != null && <div>{orderAmount} {currency}</div>}
    {orderAmountMinor != null && <div>{currency && /^[A-Z]{3}$/.test(currency)
      ? `${formatPartnerAmount(orderAmountMinor, currency)} ${currency}` : `${orderAmountMinor} minor ${currency ?? ""}`}</div>}
  </div>;
}

function PartnerActivity(props: DirectoryProps) {
  const { projectId, userId, search } = props;
  const admin = useIsWorkspaceAdmin() === true;
  const workspaceId = useUrlWorkspaceId();
  const view = useDirectory(props, ["createdAt", "eventType", "status"] as const, {
    eventName: tr("Событие", "Event name"), eventType: tr("Тип", "Event type"), status: tr("Статус", "Status"),
    participantEmail: tr("Email клиента", "Customer email"), programName: tr("Программа", "Program name"),
    programId: tr("ID программы", "Program ID"), referralId: tr("ID приглашения", "Referral ID"),
    definitionId: tr("ID определения", "Definition ID"),
  }, "partner.activity", [[tr("Событие", "Event")], [tr("Программа", "Program"), "programName", "programId"],
    [tr("Клиент", "Customer"), "participantEmail"], [tr("Приглашение", "Referral"), "referralId"],
    [tr("Заказ", "Order")], [tr("Статус", "Status"), "status"], [tr("Создано", "Created")]]);
  const rows = useConsoleQuery("partner.activity", view.input, projectId, { expectedUserId: userId });
  const detail = useConsoleQuery("partner.event", { id: search.detail ?? "" }, projectId,
    { enabled: !!search.detail, expectedUserId: userId });
  const event = detail.data;
  function program(row: Activity) {
    if (!row.programId) return tr("Без программы", "No program");
    return <Link className={linkStyle} to="/$workspaceId/$projectId/partners/$programId" params={{ workspaceId, projectId, programId: row.programId }}>
      {row.programName ?? `${tr("Неизвестная программа", "Unknown program")} (${row.programId})`}</Link>;
  }
  function participant(row: Activity) {
    return row.participantId ? <Link className={linkStyle} to="/$workspaceId/$projectId/participants/$id" params={{ workspaceId, projectId, id: row.participantId }}>
      {row.participantName || row.participantEmail || row.participantExternalId || row.participantId}
      {row.participantName && (row.participantEmail || row.participantExternalId) && <> · {row.participantEmail || row.participantExternalId}</>}
    </Link> : tr("Не указан", "Not supplied");
  }
  function referral({ referralId }: Activity) {
    return referralId && <button className={linkStyle} onClick={() => props.change({ directory: "partner", filters: { referralId } })}>{referralId}</button>;
  }
  return <>
    {admin && !rows.error && !!rows.data?.definitions.length && <ManualEvent {...props} definitions={rows.data.definitions} />}
    {view.controls}
    {search.detail && <section className="space-y-2 border-y py-3">
      <Button size="sm" variant="outline" onClick={() => view.detail()}>{tr("Закрыть", "Close detail")}</Button>
      <ReadState query={detail} />
      {event && !detail.error && <>
        <h3 className="text-base font-semibold">{event.eventName} · {event.id}</h3>
        <p>{event.eventType} · {event.profile} · {event.mode} · {event.schemaVersion ? `V${event.schemaVersion}` : tr("Версия неизвестна", "Unknown version")}</p>
        <p>{tr("Канал", "Transport")}: {event.transport} · {tr("Источник в metadata", "Metadata source")}: {event.source ?? "—"}</p>
        <p>{formatPartnerDate(event.occurredAt ?? event.createdAt)} · {program(event)} · {participant(event)}</p>
        <Order row={event} />
        {event.referralId && <p>{tr("Приглашение", "Referral")}: {referral(event)}</p>}
        <p>{tr("Статус", "Status")}: {event.status} · <strong>{tr("Исход", "Outcome")}: {event.outcome}</strong></p>
        <div className="flex flex-wrap gap-2">{tr("Награды", "Rewards")}:
          {event.rewardIds.length === 0 ? "—" : event.rewardIds.map(id => <Link key={id} className={linkStyle}
            to="/$workspaceId/$projectId/rewards" params={{ workspaceId, projectId }}
            search={{ directory: "partner", detail: id, filters: { eventId: event.id } }}>{id}</Link>)}
        </div>
        <ol className="divide-y">{event.history.map((change, i) => <li className="py-1" key={i}>
          {formatPartnerDate(change.changedAt)} · {change.actorId} · {change.fromStatus} → {change.toStatus}: {change.reason}
        </li>)}</ol>
        {admin && event.mode === "classic" && event.outcome !== "unknown" &&
          <ManualStatus key={event.id} {...props} event={event} />}
      </>}
    </section>}
    <DirectoryTable query={rows} pager={view.pager} columns={view.columns}
      cells={row => [<><button className={linkStyle} onClick={() => view.detail(row.id)}>{row.eventName}</button>
        <div>{row.eventType} · {row.transport}{row.schemaVersion && ` · V${row.schemaVersion}`}</div></>, program(row), participant(row),
        referral(row), <Order row={row} />, row.status, formatPartnerDate(row.createdAt)]} />
  </>;
}

function ManualStatus(props: DirectoryProps & { event: Activity }) {
  const action = usePartnerAction(props);
  const { event } = props;
  const [reason, setReason] = useState("");
  function button(status: ConsoleRequest<"partner.eventStatus">["status"], label: string) {
    return <Button size="sm" variant="outline" disabled={!reason.trim() || action.busy}
      onClick={() => void action.run("partner.eventStatus", { id: event.id, status, reason: reason.trim() }, () => setReason(""))}>{label}</Button>;
  }
  return <div className="space-y-2">
    <p>{tr("Отметка не меняет исход и не создаёт награду.", "A status change does not change the outcome or issue rewards.")}</p>
    <label>{tr("Причина", "Reason")}<input className={inputStyle} name="reason" value={reason} onChange={e => setReason(e.target.value)} /></label>
    <div className="flex flex-wrap gap-2">
      {event.status === "pending" && button("processed", tr("Отметить обработанным", "Mark processed"))}
      {event.status === "failed" && button("pending", tr("Вернуть в ожидание", "Return to pending"))}
      {event.status !== "failed" && button("failed", tr("Отметить ошибку", "Mark failed"))}
    </div>
    {action.notice}
  </div>;
}

function ManualEvent(props: DirectoryProps & { definitions: string[] }) {
  const action = usePartnerAction(props);
  const [error, setError] = useState("");
  const [type, setType] = useState(props.definitions[0]);
  return <details className="border-y py-3">
    <summary className="cursor-pointer font-medium">{tr("Ввести событие V1", "Record a V1 event")}</summary>
    <form className="mt-3 grid gap-3 sm:grid-cols-2" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      const value = (key: string) => {
        const raw = formText(data, key);
        return (key.endsWith("Id") ? raw : raw.trim()) || undefined;
      };
      const raw = value("customData");
      let customData: Record<string, unknown> | undefined;
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError();
          customData = parsed;
        } catch { setError(tr("Введите объект JSON.", "Enter a JSON object.")); return; }
      }
      setError("");
      const amount = value("orderAmount");
      void action.run("partner.eventCreate", {
        eventType: formText(data, "eventType"), programId: value("programId"), participantId: value("participantId"), referralId: value("referralId"),
        metadata: { schemaVersion: 1, source: value("source") === "api" ? "api" : "auto", reason: value("metadataReason"),
          orderId: value("orderId"), orderAmount: amount ? Number(amount) : undefined,
          productIds: value("productIds")?.split(",").map(item => item.trim()).filter(Boolean), customData },
      }, ({ eventId }) => {
        form.reset(); setType(props.definitions[0]); props.change({ directory: "partner", detail: eventId });
      });
    }}>
      <label>{tr("Тип события", "Event type")}<select className={inputStyle} name="eventType" value={type} onChange={event => setType(event.target.value)}>
        {props.definitions.map(value => <option key={value}>{value}</option>)}</select></label>
      <label>{tr("Источник в metadata", "Metadata source")}<select className={inputStyle} name="source"><option>auto</option><option>api</option></select></label>
      {Object.entries({ programId: "Program ID", participantId: "Participant ID", referralId: "Referral ID", orderId: "Order ID",
        productIds: tr("ID товаров через запятую", "Product IDs, comma separated"), metadataReason: tr("Описание", "Description") }).map(([name, label]) =>
        <label key={name}>{label}<input className={inputStyle} name={name} required={name === "orderId" && type === "purchase"} /></label>)}
      <label>{tr("Сумма заказа", "Order amount")}<input className={inputStyle} type="number" step="any" name="orderAmount" /></label>
      <label>customData (JSON)<textarea className="block w-full rounded-md border p-2" name="customData" /></label>
      <div className="space-y-2 sm:col-span-2">
        <p>{tr("Создаёт реальное событие web и может начислить награды.", "Records a web event and may issue rewards.")}</p>
        <Button type="submit" disabled={action.busy}>{tr("Создать событие", "Record event")}</Button>
        {error && <p role="alert">{error}</p>}{action.notice}
      </div>
    </form>
  </details>;
}
