import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import type { PortalRequest, PortalResponse } from "@refref/api-contracts/apps/v1";
import { inputRefcodeSchema } from "@refref/api-contracts/v1";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@refref/ui/components/ui/table";
import { ConsoleError } from "../../lib/console-client";
import { partnerClient } from "../../lib/partner-client";
import { formatPartnerAmount, formatPartnerDate, tr } from "../../lib/partner-language";
import { usePortalRefusal } from "./portal-session";

type Read = "memberships" | "summary" | "codeStats" | "participation" | "wallet" | "commissions";
type Reload = (notice?: string) => void;

// Keep private results on the mounted page only. A different request (including
// a retry) hides the previous result during render, before effect cleanup.
export function PortalRead<K extends Read>({ userId, operation, input, children }: {
  userId: string;
  operation: K;
  input: PortalRequest<K>;
  children: (value: PortalResponse<K>, reload: Reload) => ReactNode;
}) {
  const refuse = usePortalRefusal();
  const [attempt, setAttempt] = useState({ notice: "" });
  const request = useMemo(() => ({ userId, operation, input, attempt }), [userId, operation, input, attempt]);
  const [result, setResult] = useState<{ request: typeof request; data: PortalResponse<K> | null }>();
  const reload = (notice = "") => setAttempt({ notice });
  useEffect(() => {
    const controller = new AbortController();
    const { userId, operation, input } = request;
    partnerClient(operation, input, controller.signal, userId).then(data => {
      if (!controller.signal.aborted) setResult({ request, data });
    }, error => {
      if (!controller.signal.aborted && !refuse(error)) setResult({ request, data: null });
    });
    return () => controller.abort();
  }, [request, refuse]);

  const data = result?.request === request ? result.data : undefined;
  return <>
    {attempt.notice && <p role="status">{attempt.notice}</p>}
    {data === undefined ? <p role="status">{tr("Загрузка…", "Loading…")}</p> : data === null ? (
      <div role="alert" className="space-y-2">
        <p>{operation === "codeStats" ? tr("Не удалось загрузить статистику. Это не означает, что покупок нет.", "Could not load statistics. This does not mean there were no purchases.")
          : tr("Не удалось загрузить данные. Повторите запрос.", "Could not load the details. Try again.")}</p>
        <Button type="button" variant="outline" onClick={() => reload()}>{tr("Повторить", "Retry")}</Button>
      </div>
    ) : children(data, reload)}
  </>;
}

type Change = "createCode" | "setCodeActive" | "join";

export function usePortalChange(userId: string, onSaved: () => void, onConflict: () => void) {
  const refuse = usePortalRefusal();
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => active.current?.abort(), []);

  async function save<K extends Change>(operation: K, input: PortalRequest<K>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setError("");
    try {
      await partnerClient(operation, input, controller.signal, userId);
    } catch (reason) {
      if (controller.signal.aborted || refuse(reason)) return;
      if (reason instanceof ConsoleError && reason.status === 409) {
        onConflict();
        return;
      }
      active.current = null;
      setPending(false);
      setError(reason instanceof ConsoleError && reason.status === 400
        ? tr("Проверьте код и повторите попытку.", "Check the code and try again.")
        : tr("Изменение не подтверждено. Обновите данные или повторите тот же запрос.", "Change not confirmed. Refresh the page or retry the same request."));
      return;
    }
    if (!controller.signal.aborted) onSaved();
  }
  return { save, pending, error };
}

type CodeStatus = "available" | "taken" | "invalid" | "unavailable" | "conflict";

export function PartnerCodeForm({ userId, programId, pending, submit, initial = "", existing, termsId, refresh }: {
  userId: string;
  programId: string;
  pending: boolean;
  submit: (code: string) => void;
  initial?: string;
  existing?: string;
  termsId?: string;
  refresh: () => void;
}) {
  const id = useId();
  const refuse = usePortalRefusal();
  const [accepted, setAccepted] = useState(false);
  const [draft, setDraft] = useState({ value: initial });
  const [check, setCheck] = useState<{ draft: typeof draft; status: CodeStatus }>();
  const code = existing === undefined ? inputRefcodeSchema.safeParse(draft.value).data : undefined;
  useEffect(() => {
    if (!code) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      partnerClient("codeAvailability", { programId, code }, controller.signal, userId).then(result => {
        if (controller.signal.aborted) return;
        setCheck({ draft, status: result.code !== code ? "unavailable" : result.available ? "available" : "taken" });
      }, error => {
        if (controller.signal.aborted || refuse(error)) return;
        const status = error instanceof ConsoleError ? error.status : null;
        setCheck({ draft, status: status === 400 ? "invalid" : status === 409 ? "conflict" : "unavailable" });
      });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [code, draft, programId, refuse, userId]);

  const status = !draft.value.trim() ? "empty" : !code ? "invalid" : check?.draft === draft ? check.status : "checking";
  const message = {
    empty: tr("От 3 до 32 латинских букв или цифр. Регистр не важен.", "Use 3–32 letters (A–Z) or digits. Case does not matter."),
    invalid: tr("Нужны 3–32 латинские буквы или цифры. Зарезервированные слова недоступны.", "Use 3–32 letters (A–Z) or digits. Reserved words are not allowed."),
    checking: tr("Проверяем доступность…", "Checking availability…"),
    available: tr("Код доступен. Проверка не резервирует код.", "Code available. This check does not reserve it."),
    taken: tr("Этот промокод уже занят. Выберите другой.", "Code already taken. Choose another."),
    unavailable: tr("Не удалось проверить код.", "Could not check the code."),
    conflict: tr("Проверьте действующие условия программы.", "Check the current program terms."),
  }[status];
  const selected = existing ?? (status === "available" ? code : undefined);
  const disabled = pending || !selected || (!!termsId && !accepted);
  return (
    <form className="max-w-prose space-y-3" onSubmit={event => {
      event.preventDefault();
      if (!disabled && selected) submit(selected);
    }}>
      {existing !== undefined ? (
        <p>{tr("Ваш первый код сохранится", "Your first code will stay the same")}: <code className="break-all font-semibold">{existing}</code></p>
      ) : <div className="grid gap-1.5">
        <label className="font-medium" htmlFor={id}>{termsId ? tr("Промокод", "Referral code") : tr("Дополнительный промокод", "Additional referral code")}</label>
        <Input id={id} name="code" className="max-w-sm" value={draft.value} maxLength={64} required disabled={pending}
          autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
          onChange={event => setDraft({ value: event.target.value })}
          aria-describedby={`${id}-status`} aria-invalid={status === "invalid" || status === "taken"} />
        <p className="text-muted-foreground" id={`${id}-status`} role="status" aria-live="polite">{message}</p>
        {(status === "unavailable" || status === "conflict") && <Button type="button" className="justify-self-start" variant="outline"
          onClick={() => status === "conflict" ? refresh() : setDraft({ value: draft.value })}>
          {tr("Повторить проверку", "Retry check")}
        </Button>}
      </div>}
      {termsId && <div className="flex items-start gap-2">
        <input id="accept-programme-rules" type="checkbox" required checked={accepted} disabled={pending}
          onChange={event => setAccepted(event.target.checked)} className="mt-0.5 size-4 shrink-0 accent-primary" />
        <label htmlFor="accept-programme-rules">{tr("Я принимаю эту редакцию правил программы. Это не согласие на рекламные рассылки.", "I accept this edition of the program rules. This does not subscribe me to marketing emails.")}</label>
      </div>}
      <Button type="submit" disabled={disabled}>{pending ? tr("Сохраняем…", "Saving…")
        : !termsId ? tr("Создать код", "Create code") : existing !== undefined ? tr("Принять редакцию", "Accept updated rules")
        : tr("Подключиться и получить код", "Join and get code")}</Button>
    </form>
  );
}

const noInput = {};
const selectClass = "max-w-full rounded-lg border bg-background px-2 py-1.5 text-sm";

export function PartnerDashboard({ userId, productId, children }: {
  userId: string; productId?: string; children: (projectId: string) => ReactNode;
}) {
  const navigate = useNavigate();
  return (
    <div className="min-w-0 space-y-5 text-sm">
      <h1 className="text-2xl font-semibold">{tr("Мои промокоды", "My referral codes")}</h1>
      <details>
        <summary className="cursor-pointer">{tr("Идентификатор аккаунта RefRef", "RefRef account ID")}</summary>
        <code className="break-all select-all">{userId}</code>
      </details>
      <PortalRead userId={userId} operation="memberships" input={noInput}>{memberships => {
        const projects = memberships.filter(project => project.environment === "live");
        if (!projects.length) return <p>{tr("Нет подключённых проектов. Откройте ссылку для участия и примите правила программы.", "No projects yet. Open a program’s invitation link and accept its rules to join.")}</p>;
        const selected = productId === undefined && projects.length === 1 ? projects[0]
          : projects.find(project => project.projectId === productId);
        return <>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="partner-project" className="font-medium">{tr("Проект", "Project")}</label>
            <select id="partner-project" className={selectClass} value={selected?.projectId ?? ""}
              onChange={event => void navigate({ to: "/participant-portal", search: { productId: event.target.value } })}>
              <option value="" disabled>{tr("Выберите проект", "Select a project")}</option>
              {projects.map(project => <option key={project.projectId} value={project.projectId}>{project.projectName}</option>)}
            </select>
          </div>
          {!selected && productId !== undefined && <p role="alert">{tr("Проект недоступен. Выберите проект из списка.", "Project unavailable. Choose a project from the list.")}</p>}
          {selected && children(selected.projectId)}
          {selected && <Project key={selected.projectId} projectId={selected.projectId} userId={userId} />}
        </>;
      }}</PortalRead>
    </div>
  );
}

function Project({ userId, projectId }: { userId: string; projectId: string }) {
  const input = useMemo(() => ({ projectId }), [projectId]);
  const [days, setDays] = useState(30);
  return <PortalRead userId={userId} operation="summary" input={input}>{(summary, reload) => {
    if (summary.projectId !== projectId) return <p role="alert">{tr("Проект недоступен.", "Project unavailable.")}</p>;
    if (!summary.programs.length) return <p>{tr("Программ пока нет. Откройте ссылку для участия.", "No programs yet. Open a program’s invitation link to join.")}</p>;
    return <>
      <Programs userId={userId} summary={summary} reload={reload} />
      <section className="min-w-0 space-y-3 border-t pt-5">
        <h2 className="text-lg font-semibold">{tr("Покупки и комиссии", "Purchases and commissions")}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="partner-period">{tr("Период покупок", "Purchase period")}</label>
          <select id="partner-period" className={selectClass} value={days} onChange={event => setDays(Number(event.target.value))}>
            {[30, 90, 365].map(value => <option key={value} value={value}>{tr(`Последние ${value} дней`, `Last ${value} days`)}</option>)}
          </select>
          <Button type="button" variant="outline" onClick={() => reload()}>{tr("Обновить результаты", "Refresh results")}</Button>
        </div>
        <Statistics key={days} days={days} projectId={projectId} userId={userId} />
      </section>
    </>;
  }}</PortalRead>;
}

function Programs({ userId, summary, reload }: {
  userId: string;
  summary: PortalResponse<"summary">;
  reload: Reload;
}) {
  // One write at a time: refreshing the summary replaces every program form.
  const change = usePortalChange(userId,
    () => reload(tr("Изменения сохранены.", "Changes saved.")),
    () => reload(tr("Код занят или условия изменились. Проверьте код и действующие правила.", "Code taken or terms changed. Check the code and review the current rules.")));
  return <>
    <p className="max-w-prose text-muted-foreground">{tr("Сообщите код покупателю для ручного ввода. Отключение кода не удаляет историю покупок и начислений.", "Share the code for buyers to enter manually. Disabling it keeps past purchases and commissions intact.")}</p>
    {summary.programs.map(renderProgram)}
    {change.error && <p role="alert">{change.error}</p>}
  </>;

  function renderProgram(program: PortalResponse<"summary">["programs"][number]) {
    const { programId, programName, status, codes, acceptances } = program;
    const canEnable = program.canActivateCodes === true;
    return <section key={programId} aria-label={programName} className="min-w-0 space-y-4 rounded-xl border p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="break-words text-lg font-semibold">{programName}</h2>
        {status === "active" ? <Link className="underline" to="/participant-portal/join/$programId" params={{ programId }}>
          {tr("Проверить новые правила", "Check for new rules")}
        </Link> : <span>{tr("Программа неактивна", "Program inactive")}</span>}
      </div>
      {codes.length ? <ul className="divide-y border-y">{codes.map(code => (
        <li key={code.codeId} className="flex flex-wrap items-center gap-2 py-3">
          <code className="break-all text-lg font-semibold select-all">{code.code}</code>
          <span className="mr-auto text-muted-foreground">{code.isActive ? tr("Включён", "Active") : tr("Выключен", "Disabled")}</span>
          <CopyCode code={code.code} />
          <Button type="button" variant="outline" disabled={change.pending || (!code.isActive && !canEnable)}
            onClick={() => void change.save("setCodeActive", { projectId: summary.projectId, codeId: code.codeId, isActive: !code.isActive })}>
            {code.isActive ? tr("Отключить код", "Disable code") : tr("Включить код", "Activate code")}<span className="sr-only"> {code.code}</span>
          </Button>
        </li>
      ))}</ul> : <p>{tr("Кодов пока нет.", "No codes yet.")}</p>}
      {acceptances.length ? <details>
        <summary className="cursor-pointer font-medium">{tr("Принятые редакции правил", "Accepted rules")}</summary>
        <ul className="mt-2 space-y-2">{acceptances.map(item => <li key={item.termsId}>
          <Link className="underline" to="/participant-portal/rules/$termsId" params={{ termsId: item.termsId }}>
            {tr("Редакция", "Edition")} {item.version} ({formatPartnerDate(item.publishedAt)})
          </Link>{" "}{tr("принята", "accepted")} {formatPartnerDate(item.acceptedAt)}
        </li>)}</ul>
      </details> : <p>{tr("Нет принятых редакций. Для создания и включения кодов примите действующие правила.", "No rules accepted. Accept the current rules to create or activate codes.")}</p>}
      {!canEnable && status === "active" && acceptances.length > 0 && <p>{tr(
        "Создание и включение кодов недоступны. Проверьте период программы и новые правила.",
        "Creating or activating codes is unavailable. Check the program dates and any new rules.")}</p>}
      {canEnable && <PartnerCodeForm userId={userId} programId={programId} pending={change.pending}
        refresh={reload} submit={code => void change.save("createCode", { programId, code })} />}
    </section>;
  }
}

function CopyCode({ code }: { code: string }) {
  const [notice, setNotice] = useState("");
  return <>
    <Button type="button" variant="outline" onClick={async () => {
      try {
        await navigator.clipboard.writeText(code);
        setNotice(tr("Промокод скопирован.", "Code copied."));
      } catch {
        setNotice(tr("Выделите и скопируйте код вручную.", "Select and copy the code manually."));
      }
    }}>{tr("Скопировать код", "Copy code")}<span className="sr-only"> {code}</span></Button>
    <span role="status">{notice}</span>
  </>;
}

function Statistics({ days, projectId, userId }: { days: number; projectId: string; userId: string }) {
  const [input] = useState(() => {
    const to = new Date();
    return { projectId, from: new Date(to.getTime() - days * 86_400_000), to };
  });
  return <>
    <p className="text-muted-foreground">{formatPartnerDate(input.from)} – {formatPartnerDate(input.to)}. {tr("По времени оплаты. Статус выдачи комиссии не означает распределения выплат по кодам.", "By payment time. Disbursement status does not allocate payouts to individual codes.")}</p>
    <PortalRead userId={userId} operation="codeStats" input={input}>{rows => !rows.length ? <p>{tr("Кодов пока нет.", "No codes yet.")}</p> : (
      <Table className="tabular-nums">
        <caption className="sr-only">{tr("Подтверждённые покупки и комиссии по коду и валюте", "Paid purchases and commissions by code and currency")}</caption>
        <TableHeader><TableRow>
          {[tr("Программа и код", "Program and code"), tr("Основание", "Source"), tr("Валюта", "Currency"), tr("Покупки", "Purchases"), tr("Уплачено", "Amount paid"),
            tr("Корректировка оплаты", "Payment adjustment"), tr("Оплата после возвратов", "Net paid"),
            tr("Корректировка комиссий", "Commission adjustment"), tr("Комиссии всех статусов", "Net across all statuses"),
            tr("Ожидает одобрения", "Pending"), tr("Одобрено", "Approved"), tr("Отклонено", "Rejected"), tr("Отмечено выданным", "Disbursed")]
            .map(label => <TableHead scope="col" key={label}>{label}</TableHead>)}
        </TableRow></TableHeader>
        <TableBody>{rows.map(row => {
          const label = <TableHead scope="row">{row.programName} / <code>{row.code}</code></TableHead>;
          return row.metrics.length ? row.metrics.map(metric => (
            <TableRow key={`${row.codeId}:${metric.mode}:${metric.currency}`}>
              {label}<TableCell>{metric.mode === "offer" ? tr("Счёт", "Invoice") : tr("Заказ", "Order")}</TableCell>
              <TableCell>{metric.currency}</TableCell><TableCell>{metric.paidPurchases}</TableCell>
              {[metric.paidAmountMinor, metric.adjustedPaidMinor, metric.netPaidMinor, metric.adjustedMinor, metric.netMinor,
                metric.pendingMinor, metric.approvedMinor, metric.rejectedMinor, metric.disbursedMinor]
                .map((amount, index) => <TableCell key={index}>{formatPartnerAmount(amount, metric.currency)}</TableCell>)}
            </TableRow>
          )) : <TableRow key={row.codeId}>{label}<TableCell colSpan={12}>{tr("За этот период подтверждённых покупок нет.", "No paid purchases in this period.")}</TableCell></TableRow>;
        })}</TableBody>
      </Table>
    )}</PortalRead>
  </>;
}
