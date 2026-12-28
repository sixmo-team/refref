import { useState, type FormEvent } from "react";
import { payoutViewSchema, type ConsoleRequest, type ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { partnerCurrencySchema } from "@refref/api-contracts/v1";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { formText } from "@refref/ui/lib/utils";
import { consoleClient } from "../../lib/console";
import { ConsoleError, isAccessRefusal } from "../../lib/console-client";
import { partnerClient, usePartnerWrite, usePrivateQuery } from "../../lib/partner-client";
import { formatPartnerAmount, formatPartnerDate, tr } from "../../lib/partner-language";

type Scope = { projectId: string; userId: string } & (
  { workspaceId: string; refuse?: never } | { workspaceId?: never; refuse: (error: unknown) => boolean }
);
type Page = ConsoleResponse<"partner.payouts">;
type Item = Page["items"][number];
type Filters = Omit<ConsoleRequest<"partner.payouts">, "cursor">;
type Claim = ConsoleResponse<"partner.payoutClaim">;
type Action = "partner.payoutClaim" | "partner.payoutComplete" | "partner.payoutReject";
const statuses = payoutViewSchema.shape.status.options;
const label = (status: Item["status"]) => ({
  requested: tr("Запрошено", "Requested"), processing: tr("В работе", "Processing"),
  completed: tr("Выплачено", "Completed"), rejected: tr("Отклонено", "Rejected"),
})[status];

// Only retain page boundaries, never previous recipients or results.
export function useHistoryPages<T>(initial: T) {
  const [{ filters, cursors, notice, revision }, setPage] = useState<{
    filters: T; cursors: string[]; notice: string; revision: number;
  }>({ filters: initial, cursors: [], notice: "", revision: 0 });
  function load(filters: T, cursors: string[] = [], notice = "") {
    setPage(current => ({ filters, cursors, notice, revision: current.revision + 1 }));
  }
  return { filters, cursors, notice, revision, load,
    refresh: (pages?: string[], message?: string) => load(filters, pages, message) };
}

export function HistoryPages({ cursors, nextCursor, change, busy }: {
  cursors: string[]; nextCursor: string | null; change: (pages: string[]) => void; busy?: boolean;
}) {
  if (!cursors.length && !nextCursor) return null;
  return <div className="flex flex-wrap items-center gap-2">
    {cursors.length > 0 && <>
      <Button variant="outline" disabled={busy} onClick={() => change([])}>{tr("К началу", "First page")}</Button>
      <Button variant="outline" disabled={busy} onClick={() => change(cursors.slice(0, -1))}>{tr("Назад", "Previous page")}</Button>
    </>}
    <span>{tr("Страница", "Page")} {cursors.length + 1}</span>
    {nextCursor && <Button variant="outline" disabled={busy} onClick={() => change([...cursors, nextCursor])}>{tr("Далее", "Next page")}</Button>}
  </div>;
}

export function PayoutRequests(props: Scope) {
  // A refresh revokes opened bank details even when the filters have not changed.
  const { filters, cursors, notice, revision, load, refresh } = useHistoryPages<Filters>({});
  return <section className="space-y-3">
    <h2 className="text-lg font-semibold">{tr("Заявки на вывод", "Payout requests")}</h2>
    <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const status = formText(form, "status"), currency = formText(form, "currency");
      load({ status: statuses.find(value => value === status),
        currency: partnerCurrencySchema.options.find(value => value === currency),
        participantId: formText(form, "participantId") || undefined });
    }}>
      <label>{tr("Статус", "Status")}<select name="status" className="block rounded-lg border bg-background p-2">
        <option value="">{tr("Все статусы", "All statuses")}</option>
        {statuses.map(value =>
          <option value={value} key={value}>{label(value)}</option>)}
      </select></label>
      <label>{tr("Валюта", "Currency")}<select name="currency" className="block rounded-lg border bg-background p-2">
        <option value="">{tr("Все валюты", "All currencies")}</option>
        {partnerCurrencySchema.options.map(value => <option key={value}>{value}</option>)}
      </select></label>
      {props.workspaceId && <label>{tr("ID участника", "Participant ID")}<Input name="participantId" maxLength={512} /></label>}
      <Button variant="outline" type="submit">{tr("Обновить список", "Refresh list")}</Button>
    </form>
    {notice && <p role="status">{notice}</p>}
    <Requests key={JSON.stringify([props.workspaceId, props.projectId, props.userId, revision])} scope={props} filters={filters}
      cursors={cursors} refresh={refresh} />
  </section>;
}

// Bank details and confirmation evidence live only in this request, never in
// the shared Console query/mutation cache. Changing filters cancels both reads and writes.
function Requests({ scope, filters, cursors, refresh }: {
  scope: Scope; filters: Filters; cursors: string[]; refresh: (pages?: string[], notice?: string) => void;
}) {
  const { userId, projectId, workspaceId, refuse } = scope;
  const cursor = cursors.at(-1);
  const query = usePrivateQuery<Page>(
    [workspaceId, projectId, userId, "payouts", filters, cursor],
    ({ signal }) => workspaceId
      ? consoleClient(workspaceId, "partner.payouts", { ...filters, cursor }, projectId, { signal, expectedUserId: userId })
      : partnerClient("payouts", { projectId, status: filters.status, currency: filters.currency, cursor }, signal, userId),
    refuse,
  );
  const [claim, setClaim] = useState<Claim>();
  const [error, setError] = useState<string>();
  const { pending: busy, begin, release } = usePartnerWrite();

  async function act<K extends Action>(row: Item, operation: K, input: ConsoleRequest<K>) {
    if (!workspaceId) return;
    const signal = begin();
    if (!signal) return;
    try {
      const response: Claim = await consoleClient(workspaceId, operation, input, projectId,
        { signal, expectedUserId: userId });
      if (signal.aborted) return;
      const expected = operation === "partner.payoutClaim" ? "processing" : operation === "partner.payoutComplete" ? "completed" : "rejected";
      if (response.id !== row.id || response.projectId !== projectId || response.participantId !== row.participantId ||
        response.amountMinor !== row.amountMinor || response.currency !== row.currency || response.status !== expected ||
        (expected === "processing" && (response.assignedTo !== userId || !response.recipient))) {
        setError("");
        setClaim(undefined);
        return;
      }
      if (expected === "processing") setClaim(response);
      else refresh(undefined, `${row.id}: ${label(expected)}`);
    } catch (reason) {
      if (signal.aborted) return;
      setClaim(undefined);
      // A lost response can mean a successful transfer confirmation. Do not
      // expose actions on the old row until an authorized read resolves it.
      if (isAccessRefusal(reason)) setError("");
      else if (reason instanceof ConsoleError && reason.status === 409)
        setError(tr("Состояние, покрытие или доказательства изменились. Обновите список и проверьте перевод.", "The state, funds or evidence changed. Refresh and verify the transfer."));
      else
        setError(tr("Действие не подтверждено. Обновите список и сверьтесь с банком. Не повторяйте перевод.", "Action not confirmed. Refresh and check with the bank. Do not send money again."));
    } finally {
      if (!signal.aborted) release();
    }
  }
  if (query.isPending) return <p role="status">{tr("Загрузка…", "Loading…")}</p>;
  if (query.isError || error !== undefined) return <p role="alert">{error || tr("Заявки недоступны. Проверьте доступ и обновите список.", "Requests unavailable. Check access and refresh the list.")}</p>;
  const { items, nextCursor } = query.data;
  return <>
    {!items.length && <p>{tr("Нет заявок по этим условиям.", "No matching requests.")}</p>}
    <ul className="divide-y [overflow-wrap:anywhere]">{items.map(row => {
      const selected = claim?.id === row.id ? claim : undefined;
      const current = selected ?? row;
      const mine = row.status === "processing" && row.assignedTo === userId;
      const available = workspaceId && (row.status === "requested" || mine);
      return <li key={row.id} className="space-y-3 py-3">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <strong className="tabular-nums">{formatPartnerAmount(BigInt(row.amountMinor), row.currency)} {row.currency}</strong>
          <span>{label(current.status)}</span>
          <span className="text-muted-foreground">{formatPartnerDate(new Date(row.createdAt))}</span>
          <span>{tr("Заявка", "Request")} {row.id}</span>
        </div>
        {workspaceId && <p>{tr("Участник", "Participant")}: {row.participantId}
          {current.assignedTo && <> · {tr("Исполнитель", "Assigned to")}: {current.assignedTo}</>}
        </p>}
        {row.completedAt && <p>{tr("Выплачено", "Paid")}: {formatPartnerDate(new Date(row.completedAt))}</p>}
        {current.executionMethod && <p>{tr("Способ", "Method")}: {current.executionMethod} / {current.provider}
          {row.externalReference && <> · {tr("Номер перевода", "Transfer reference")}: <code>{row.externalReference}</code></>}
        </p>}
        {workspaceId && current.audit && <details>
          <summary>{tr("История статусов", "Transition audit")}</summary>
          <ol>{current.audit.map(entry => <li key={entry.status}>
            {formatPartnerDate(new Date(entry.at))} · {label(entry.status)} · {entry.actorId}{entry.reason && ` · ${entry.reason}`}
          </li>)}</ol>
        </details>}
        {available && !claim && <Button name="claim" disabled={busy} onClick={() => void act(row, "partner.payoutClaim", { id: row.id })}>
          {row.status === "requested" ? tr("Взять в работу", "Claim request") : tr("Проверить назначение и открыть реквизиты", "Verify assignment and show recipient")}
        </Button>}
        {selected?.recipient && <div className="space-y-3 border-l-2 border-primary pl-4">
          <p className="font-medium">{tr("Получатель", "Recipient")}: {selected.recipient.name}</p>
          <p className="whitespace-pre-wrap select-text">{selected.recipient.details}</p>
          <Button variant="outline" disabled={busy} onClick={() => refresh()}>{tr("Скрыть реквизиты", "Hide recipient")}</Button>
        </div>}
        {available && (selected || !claim) && <>
          {(selected || mine) && <Proof row={row} busy={busy} submit={input => void act(row, "partner.payoutComplete", input)} />}
          <Rejection key={selected || mine ? "assigned" : "new"} assigned={!!selected || mine}
            busy={busy} submit={input => void act(row, "partner.payoutReject", { id: row.id, ...input })} />
        </>}
      </li>;
    })}</ul>
    <HistoryPages cursors={cursors} nextCursor={nextCursor} change={refresh} busy={busy} />
  </>;
}

function Proof({ row, busy, submit }: { row: Item; busy: boolean; submit: (input: ConsoleRequest<"partner.payoutComplete">) => void }) {
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState("");
  function record(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!verified || busy) return;
    const form = new FormData(event.currentTarget);
    const externalReference = formText(form, "externalReference").trim();
    const date = new Date(`${formText(form, "completedAt")}Z`);
    if (!externalReference || !Number.isFinite(date.getTime()) || date.getTime() < Date.parse(row.createdAt) || date.getTime() > Date.now()) {
      setError(tr("Проверьте ссылку и время перевода в UTC.", "Check the transfer reference and time in UTC."));
      return;
    }
    submit({ id: row.id, amountMinor: row.amountMinor, currency: row.currency, completedAt: date.toISOString(),
      externalReference, paymentAndNoRefundVerified: true, idempotencyKey: crypto.randomUUID() });
  }
  return <form className="max-w-prose space-y-3" autoComplete="off" onSubmit={record}>
    <p>{tr("Здесь фиксируется уже выполненный перевод. Если результат неизвестен, не повторяйте перевод и не отклоняйте заявку.",
      "Record a transfer already made. If its outcome is unknown, do not repeat it or reject the request.")}</p>
    <label className="block">{tr("Номер операции в банке", "Bank transfer reference")}<Input required name="externalReference" maxLength={200} disabled={busy} onChange={() => setVerified(false)} /></label>
    <label className="block">{tr("Время перевода (UTC)", "Transfer time (UTC)")}<Input required name="completedAt" type="datetime-local" step="0.001" disabled={busy} onChange={() => setVerified(false)} /></label>
    <label className="block"><input type="checkbox" required name="paymentAndNoRefundVerified" checked={verified} disabled={busy}
      onChange={event => setVerified(event.target.checked)} /> {tr("Подтверждаю перевод. Сверены получатель, сумма, валюта и отсутствие возврата.", "I verified the payment, recipient, amount, currency and absence of refunds.")}</label>
    {error && <p role="alert">{error}</p>}
    <Button type="submit" name="complete" disabled={busy || !verified}>{tr("Подтвердить выполненный перевод", "Confirm completed transfer")}</Button>
  </form>;
}

function Rejection({ assigned, busy, submit }: { assigned: boolean; busy: boolean;
  submit: (input: Omit<ConsoleRequest<"partner.payoutReject">, "id">) => void }) {
  const [verified, setVerified] = useState(false);
  return <details>
    <summary className="cursor-pointer">{tr("Отклонить заявку", "Reject request")}</summary>
    <form className="mt-2 max-w-prose space-y-3" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const reason = formText(new FormData(event.currentTarget), "reason").trim();
      if (!busy && reason && verified) submit({ reason, transferNotExecutedVerified: assigned && verified });
    }}>
      <label className="block">{tr("Причина", "Reason")}<Input required pattern=".*\S.*" name="reason" maxLength={500} disabled={busy} onChange={() => setVerified(false)} /></label>
      <label className="block"><input required name="transferNotExecutedVerified" type="checkbox" checked={verified} disabled={busy}
        onChange={event => setVerified(event.target.checked)} /> {assigned
          ? tr("Я проверил, что перевод не выполнен. Резерв можно снять.", "I verified the transfer was not executed. Release the reserve.")
          : tr("Отклонить заявку и снять резерв.", "Reject this request and release the reserve.")}</label>
      <Button type="submit" name="reject" variant="outline" disabled={busy || !verified}>{tr("Подтвердить отказ", "Confirm rejection")}</Button>
    </form>
  </details>;
}
