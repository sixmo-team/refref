import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { PortalRequest, PortalResponse } from "@refref/api-contracts/apps/v1";
import { majorToMinor, minorUnitsSchema } from "@refref/types";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { ConsoleError } from "../../lib/console-client";
import { partnerClient } from "../../lib/partner-client";
import { formatPartnerAmount, formatPartnerDate, tr } from "../../lib/partner-language";
import { PortalRead } from "./codes";
import { partnerMoney } from "./directory";
import { PayoutRequests } from "./payout-requests";
import { usePortalAccess } from "./portal-session";

type Scope = { userId: string; projectId: string };
type Statement = PortalResponse<"wallet">;
type Balance = Statement["balances"][number];
type Category = Statement["categories"][number];
type Request = PortalRequest<"requestPayout">;
const canWithdraw = (row: Balance) => !row.reviewHold && !row.setoffHold && row.availableMinor > 0n;
const statusLabel = (status: Category["status"]) => ({
  pending_disbursal: tr("Ожидает одобрения", "Pending"), approved: tr("Одобрено", "Approved"),
  rejected: tr("Отклонено", "Rejected"), disbursed: tr("Выдано", "Disbursed"),
})[status];
const typeLabel = (type: string) => type === "cash" ? tr("Деньги", "Cash") : type === "discount" ? tr("Скидка", "Discount") : type;

export function Wallet({ userId, projectId }: Scope) {
  const { withdrawal } = usePortalAccess();
  const [open, setOpen] = useState(withdrawal?.projectId === projectId);
  const input = useMemo(() => ({ projectId }), [projectId]);
  return <section className="min-w-0 space-y-4 border-y py-4 [overflow-wrap:anywhere]">
    <Button type="button" name="wallet" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? tr("Скрыть баланс и выплаты", "Hide balance and payouts") : tr("Баланс и выплаты", "Balance and payouts")}
    </Button>
    {open && <PortalRead userId={userId} operation="wallet" input={input}>{(statement, reload) =>
      <StatementView userId={userId} projectId={projectId} statement={statement} reload={reload} />}
    </PortalRead>}
  </section>;
}

function StatementView({ userId, projectId, statement, reload }: Scope & { statement: Statement; reload: (message?: string) => void }) {
  const { deny: refuse, withdrawal } = usePortalAccess();
  const retry = withdrawal?.projectId === projectId ? withdrawal : undefined;
  const [currency, setCurrency] = useState<Balance["currency"]>();
  const edit = useMemo(() => ({ projectId, editRecipient: "true" as const }), [projectId]);
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-semibold">{tr("Баланс по валютам", "Balance by currency")}</h2>
      <Button variant="outline" onClick={() => reload()}>{tr("Обновить баланс", "Refresh balance")}</Button>
    </div>
    <p>{tr("Выплаты относятся ко всему проекту. Одобрение комиссии не означает перевод денег.",
      "Payouts cover the entire project. Commission approval is not payment.")}</p>
    {retry && !currency && <Withdrawal userId={userId} projectId={projectId} retry={retry} reload={reload} />}
    <ul className="divide-y border-y tabular-nums">{statement.balances.map(row => {
      const { currency: unit, eligibleMinor, reservedMinor, completedMinor, availableMinor, reviewHold, setoffHold } = row;
      const held = reviewHold || setoffHold;
      return <li key={unit} className="space-y-2 py-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h3 className="font-semibold">{unit}</h3>
          <strong className="mr-auto">{availableMinor < 0n ? tr("Долг", "Debt") : held ? tr("Удержано", "On hold") : tr("К выводу", "Available")}: {formatPartnerAmount(availableMinor, unit)}</strong>
          {canWithdraw(row) && !currency && !retry && <Button name="withdraw" onClick={() => setCurrency(unit)}>
            {tr("Запросить выплату", "Request payout")} {unit}
          </Button>}
        </div>
        <p className="text-muted-foreground">
          {tr("Одобрено к расчёту", "Eligible")}: {formatPartnerAmount(eligibleMinor, unit)} · {tr("В резерве", "Reserved")}: {formatPartnerAmount(reservedMinor, unit)} · {tr("Выплачено", "Paid")}: {formatPartnerAmount(completedMinor, unit)}
        </p>
        {reviewHold && <p>{tr("Вывод приостановлен до сверки спорной корректировки.", "Withdrawals are on hold pending adjustment review.")}</p>}
        {setoffHold && <p>{tr("Нельзя погасить долг одной программы начислениями другой без согласования.", "Using earnings from another program to offset debt requires approval.")}</p>}
        {row.programs.length > 0 && <ul>{row.programs.map(program => <li key={program.programId}>
          {tr("Программа", "Program")} {program.programId}: {formatPartnerAmount(program.eligibleMinor, unit)} ({tr("корректировка", "adjustment")}: {formatPartnerAmount(program.adjustedMinor, unit)})
        </li>)}</ul>}
        {currency === unit && <PortalRead userId={userId} operation="wallet" input={edit}>{fresh => {
          const balance = fresh.balances.find(value => value.currency === unit);
          if (!balance || !canWithdraw(balance)) return <p role="alert">{tr("Баланс изменился. Обновите его перед выводом.", "Balance changed. Refresh before withdrawing.")}</p>;
          return <Withdrawal userId={userId} projectId={projectId} retry={retry} reload={reload}
            editor={{ balance, recipient: fresh.recipient, close: () => setCurrency(undefined) }} />;
        }}</PortalRead>}
      </li>;
    })}</ul>
    <PayoutRequests userId={userId} projectId={projectId} refuse={refuse} />
    <Commissions userId={userId} projectId={projectId} statement={statement} />
  </>;
}

function Withdrawal({ userId, projectId, editor, retry, reload }: Scope & {
  editor?: { balance: Balance; recipient: Statement["recipient"]; close: () => void };
  retry?: Request;
  reload: (message?: string) => void;
}) {
  const { deny: refuse, setWithdrawal } = usePortalAccess();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  function finish(message?: string) {
    setWithdrawal(undefined);
    reload(message);
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) return;
    let input = retry;
    if (!input) {
      if (!confirmed || !editor) return;
      const { currency, availableMinor } = editor.balance;
      const fields = new FormData(event.currentTarget);
      const amountMinor = majorToMinor(String(fields.get("amount")).replace(",", "."), 2);
      const name = String(fields.get("name")).trim(), details = String(fields.get("details")).trim();
      if (!name || !details || !amountMinor || !minorUnitsSchema.safeParse(amountMinor).success ||
        amountMinor === "0" || BigInt(amountMinor) > availableMinor) {
        setError(tr("Проверьте получателя, реквизиты и сумму в пределах остатка.", "Check the recipient, details and amount within the available balance."));
        return;
      }
      input = { projectId, currency, amountMinor, recipient: { name, details }, idempotencyKey: crypto.randomUUID() };
    }
    const controller = new AbortController();
    active.current = controller;
    setWithdrawal(input);
    setPending(true);
    setError("");
    try {
      const saved = await partnerClient("requestPayout", input, controller.signal, userId);
      if (controller.signal.aborted) return;
      finish(`${tr("Заявка зарегистрирована", "Request recorded")}: ${saved.id}`);
    } catch (reason) {
      if (controller.signal.aborted || refuse(reason)) return;
      if (reason instanceof ConsoleError && reason.status === 409) {
        finish(tr("Заявка не принята. Проверьте сумму, резерв и историю.", "Request not accepted. Check the balance, reserve and history."));
        return;
      }
      active.current = null;
      setPending(false);
      if (reason instanceof ConsoleError && reason.status === 400) {
        const message = tr("Проверьте сумму и реквизиты.", "Check the amount and recipient details.");
        if (!editor) return finish(message);
        setWithdrawal(undefined);
        setError(message);
      }
    }
  }
  return <form className="max-w-prose space-y-3 border-l-2 border-primary pl-4" autoComplete="off" onSubmit={submit}>
    {editor ? <fieldset className="space-y-3" disabled={pending || !!retry}>
      <label className="block">{tr("Сумма", "Amount")} {editor.balance.currency} ({tr("не более", "up to")} {formatPartnerAmount(editor.balance.availableMinor, editor.balance.currency)})
        <Input required name="amount" inputMode="decimal" maxLength={22} />
      </label>
      <label className="block">{tr("Имя получателя", "Recipient name")}<Input name="name" required maxLength={200} defaultValue={editor.recipient?.name} /></label>
      <label className="block">{tr("Реквизиты для перевода", "Transfer details")}
        <textarea className="block w-full rounded-lg border p-2" name="details" required rows={3} maxLength={1000}
          spellCheck={false} defaultValue={editor.recipient?.details} />
      </label>
      <label className="block"><input type="checkbox" required name="confirmed" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /> {tr("Я проверил сумму и реквизиты. Изменения не затронут прежние заявки.", "I checked the amount and details. Earlier requests will not change.")}</label>
    </fieldset> : retry && <p className="whitespace-pre-wrap">
      {formatPartnerAmount(BigInt(retry.amountMinor), retry.currency)} {retry.currency} · {retry.recipient.name} · {retry.recipient.details}
    </p>}
    {error && <p role="alert">{error}</p>}
    {retry && !pending && <p role="alert">{tr("Ответ не получен. Не создавайте новую заявку. Повторите исходный запрос или проверьте историю.",
      "No confirmation. Do not start a new request. Retry the original request or check history.")}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={pending || (!retry && !confirmed)}>{retry ? tr("Повторить запрос", "Retry request") : tr("Подтвердить заявку", "Confirm request")}</Button>
      <Button type="button" variant="outline" disabled={pending} onClick={retry ? () => finish() : editor?.close}>
        {retry ? tr("Проверить историю", "Check history") : tr("Отмена", "Cancel")}
      </Button>
    </div>
  </form>;
}

function Commissions({ projectId, userId, statement }: Scope & { statement: Statement }) {
  const [input, setInput] = useState<PortalRequest<"commissions">>({ projectId });
  return <section className="space-y-3">
    <h2 className="text-lg font-semibold">{tr("История начислений", "Commission history")}</h2>
    <ul className="tabular-nums">{statement.categories.map(row => <li key={JSON.stringify([row.type, row.currency, row.status])}>
      {typeLabel(row.type)} · {statusLabel(row.status)} ({row.count}): {partnerMoney(row.netMinor, row.currency)}
    </li>)}</ul>
    <div className="flex flex-wrap gap-3">
      <label>{tr("Статус", "Status")} <select className="rounded-lg border bg-background p-2" value={input.status ?? ""}
        onChange={event => setInput({ projectId, currency: input.currency, status: (event.target.value || undefined) as Category["status"] | undefined })}>
        <option value="">{tr("Все статусы", "All statuses")}</option>
        {(["pending_disbursal", "approved", "rejected", "disbursed"] as const).map(value =>
          <option value={value} key={value}>{statusLabel(value)}</option>)}
      </select></label>
      <label>{tr("Валюта", "Currency")} <select className="rounded-lg border bg-background p-2" value={input.currency ?? ""}
        onChange={event => setInput({ projectId, status: input.status, currency: (event.target.value || undefined) as Balance["currency"] | undefined })}>
        <option value="">{tr("Все валюты", "All currencies")}</option>
        {statement.balances.map(({ currency }) => <option key={currency}>{currency}</option>)}
      </select></label>
    </div>
    <PortalRead userId={userId} operation="commissions" input={input}>{({ items, nextCursor }) => <>
      {!items.length && <p>{tr("Нет начислений по этим условиям.", "No matching commissions.")}</p>}
      <ul className="divide-y tabular-nums">{items.map(row => <li key={row.id} className="space-y-1 py-3">
        <p><strong>{row.programName}</strong> · {typeLabel(row.type)} · {statusLabel(row.status)} · {formatPartnerDate(row.createdAt)}</p>
        <p>{tr("Начислено", "Original")}: {partnerMoney(row.originalMinor, row.currency)} · {tr("Корректировка", "Adjustment")}: {partnerMoney(row.adjustedMinor, row.currency)} · {tr("Итого", "Net")}: {partnerMoney(row.netMinor, row.currency)}</p>
        <p className="text-muted-foreground">ID: {row.id} {row.eventId && ` · ${tr("Событие", "Event")}: ${row.eventId}`} {row.disbursedAt && ` · ${tr("Выдано", "Disbursed")}: ${formatPartnerDate(row.disbursedAt)}`}</p>
      </li>)}</ul>
      {input.cursor && <Button variant="outline" onClick={() => setInput({ ...input, cursor: undefined })}>{tr("К началу", "First page")}</Button>}
      {nextCursor && <Button variant="outline" onClick={() => setInput({ ...input, cursor: nextCursor })}>{tr("Далее", "Next page")}</Button>}
    </>}</PortalRead>
  </section>;
}
