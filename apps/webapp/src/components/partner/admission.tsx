import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import type { ConsoleRequest, ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { referralIdentifierSchema } from "@refref/types";
import { PageHeader } from "@refref/ui/components/page-header";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { Textarea } from "@refref/ui/components/ui/textarea";
import { useConsoleMutation, useConsoleQuery, useWorkspaceId } from "../../lib/console";
import { ConsoleError, isAccessRefusal } from "../../lib/console-client";
import { formatPartnerDate, tr } from "../../lib/partner-language";
import { Field } from "../form-field";
import { PartnerTerms } from "./terms";

type Settings = ConsoleResponse<"partner.settings">;
type Proof = Omit<ConsoleRequest<"partner.enrollReferrer">, "programId">;
type Section = "rules" | "enrollment" | "owner" | "referrer" | "code";
const checkClass = "mt-0.5 size-4 shrink-0 accent-primary";
const sectionClass = "space-y-3 border-t pt-5";

// Public links and the opening action expire even when this tab stays open.
function useActivePeriod(settings: Settings | undefined) {
  const start = settings?.startDate?.getTime();
  const end = settings?.endDate?.getTime();
  const subscribe = useCallback((notify: () => void) => {
    let timer: number | undefined;
    function schedule() {
      window.clearTimeout(timer);
      const time = Date.now();
      const next = start !== undefined && start > time ? start : end !== undefined && end >= time ? end + 1 : null;
      if (next !== null) timer = window.setTimeout(refresh, Math.min(next - time, 2_147_483_647));
    }
    function refresh() { schedule(); notify(); }
    schedule();
    window.addEventListener("pageshow", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", refresh);
    };
  }, [start, end]);
  return useSyncExternalStore(subscribe, () => {
    const now = Date.now();
    return settings?.status === "active" && (start === undefined || start <= now) && (end === undefined || end >= now);
  });
}

function PublicLink({ label, path }: { label: string; path: string }) {
  const [message, setMessage] = useState("");
  const url = `${window.location.origin}/participant-portal/${path}`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setMessage(tr("Скопировано", "Copied"));
    } catch {
      setMessage(tr("Не удалось скопировать. Скопируйте адрес ссылки вручную.", "Could not copy. Copy the link address manually."));
    }
  }
  return <div className="flex flex-wrap items-center gap-2">
    <a className="underline underline-offset-4" href={url} target="_blank" rel="noopener noreferrer">{label}</a>
    <Button size="sm" variant="outline" type="button" onClick={() => {
      void copy();
    }}>{tr("Копировать ссылку:", "Copy link:")} {label}</Button>
    <span role="status" className="text-muted-foreground">{message}</span>
  </div>;
}

export function PartnerAdmission({ userId, projectId, programId, live, checking, onDenied }: {
  userId: string; projectId: string; programId: string; live: boolean; checking: boolean; onDenied: () => void;
}) {
  const query = useConsoleQuery("partner.settings", { programId }, projectId, {
    expectedUserId: userId, staleTime: 0,
  });
  const settings = query.data;
  const active = useActivePeriod(settings);
  const [draft, setDraft] = useState<string>();
  const [notice, setNotice] = useState<{ section: Section; text: string; error?: boolean }>();
  const [issued, setIssued] = useState<ConsoleResponse<"partner.enrollReferrer">>();
  const [codeId, setCodeId] = useState("");
  const client = useQueryClient();
  const mutationKey = ["partner.admission", useWorkspaceId(), projectId, programId, userId];
  const pending = useIsMutating({ mutationKey }) > 0;
  const options = { projectId, expectedUserId: userId, mutationKey, networkMode: "always" as const };
  const publish = useConsoleMutation("partner.publish", { ...options, invalidates: ["partner.list", "partner.get"] });
  const toggle = useConsoleMutation("partner.selfService", { ...options, invalidates: ["partner.list", "partner.get"] });
  const verify = useConsoleMutation("partner.verifyOwnership", options);
  const enroll = useConsoleMutation("partner.enrollReferrer", {
    ...options, invalidates: ["partner.customer", "partner.search", "customers.directory", "participants.getAll"],
  });
  const changeCode = useConsoleMutation("partner.setCodeActive", { ...options, invalidates: ["partner.customer", "partner.search"] });

  useEffect(() => {
    if (isAccessRefusal(query.error)) onDenied();
  }, [query.error, onDenied]);

  if (checking || query.isFetching || !query.isFetchedAfterMount)
    return <p role="status">{tr("Проверяем настройки…", "Checking settings…")}</p>;
  if (query.error || !settings || settings.programId !== programId) return <div role="alert" className="space-y-2">
    <p>{tr("Не удалось проверить настройки программы.", "Could not verify the program settings.")}</p>
    <Button variant="outline" onClick={() => void query.refetch()}>{tr("Повторить", "Retry")}</Button>
  </div>;

  function feedback(section: Section) {
    if (notice?.section !== section) return null;
    return <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-danger" : undefined}>{notice.text}</p>;
  }
  // Check synchronously before React disables the forms. Detach the finished
  // mutation so its submitted evidence does not remain on the observer.
  function start(section: Section, reset: () => void) {
    if (client.isMutating({ mutationKey })) return;
    setNotice(undefined);
    return {
      onSettled: reset,
      onError: (error: unknown) => {
        if (isAccessRefusal(error)) { onDenied(); return; }
        if (section === "code" && codeId === issued?.codeId) setIssued(undefined);
        const conflict = error instanceof ConsoleError && error.status === 409;
        setNotice({ section, error: true, text: conflict
          ? section === "rules" || section === "enrollment"
            ? tr("Изменение не подтверждено. Проверьте обновлённые условия и редакцию.", "Change not confirmed. Review the refreshed terms and edition.")
            : tr("Данные не совпадают с текущей привязкой или состоянием программы. Проверьте их ещё раз.", "The details conflict with existing ownership or program status. Check them again.")
          : tr("Изменение не подтверждено. Проверьте данные и повторите запрос.", "Change not confirmed. Check the details and try again.") });
        if (conflict || section === "rules" || section === "enrollment") void query.refetch();
      },
    };
  }

  const ready = active && settings.current && !!settings.termsId && !!settings.economics;
  const open = ready && settings.enabled;
  const mode = { classic: tr("Классическая", "Classic"), frozen: tr("Фиксированные условия", "Frozen"), offer: tr("Предложение", "Offer") };
  return <>
    <PageHeader title={settings.name} description={`${tr("Подключение партнёров", "Partner enrollment")} · ${live ? "Live" : "Sandbox"} · ${mode[settings.mode]} · ${tr("Версия программы", "Program version")} ${settings.version}`} />
    <section className="space-y-3">
      <h2 className="text-base font-semibold">{tr("Самостоятельное подключение", "Self-service enrollment")}</h2>
      <p>{tr("Партнёру нужен аккаунт RefRef с подтверждённой почтой, но не членство в вашей организации. Закрытие набора не отменяет участие.",
        "Partners need a verified RefRef account, not workspace membership. Closing enrollment does not remove existing partners.")}</p>
      <p role="status">{!settings.enabled ? tr("Подключение выключено.", "Enrollment is off.")
        : !ready ? tr("Подключение включено, но приём новых партнёров недоступен.", "Enrollment is enabled but cannot accept new partners.")
        : live ? tr("Набор открыт.", "Enrollment is open.") : tr("Подключение включено только в Sandbox.", "Enrollment is enabled in Sandbox only.")}</p>
      {!active && <p>{tr("Программа приостановлена или вне периода действия.", "The program is inactive or outside its active period.")}</p>}
      <Button id="toggle-partner-enrollment" variant="outline" disabled={pending || (!settings.enabled && !ready)} onClick={() => {
        const callbacks = start("enrollment", toggle.reset);
        if (callbacks) toggle.mutate({ programId, enabled: !settings.enabled }, {
          ...callbacks, onSuccess: () => { void query.refetch(); },
        });
      }}>{settings.enabled ? tr("Выключить подключение", "Close enrollment") : tr("Разрешить подключение", "Open enrollment")}</Button>
      {feedback("enrollment")}
      {live && open && settings.termsId && <>
        <PublicLink key={settings.termsId} label={tr("Правила", "Rules")} path={`rules/${encodeURIComponent(settings.termsId)}`} />
        <PublicLink label={tr("Вступление", "Join")} path={`join/${encodeURIComponent(programId)}`} />
      </>}
    </section>
    <section className={sectionClass}>
      <h2 className="text-base font-semibold">{tr("Редакция правил", "Rules edition")}</h2>
      {settings.termsId ? <p>{settings.current ? tr("Актуальная редакция", "Current edition") : tr("Устаревшая редакция", "Outdated edition")}: <code>{settings.termsId}</code>
        {settings.publishedAt && ` · ${formatPartnerDate(settings.publishedAt)}`}</p>
        : <p>{tr("Правила ещё не опубликованы.", "No rules published yet.")}</p>}
      <PartnerTerms {...settings} body="" />
      {draft !== undefined && settings.body && draft !== settings.body && <details>
        <summary className="cursor-pointer">{tr("Есть неопубликованные правки. Сравнить с последней редакцией", "Unpublished edits. Compare with the last published text")}</summary>
        <article className="my-3 max-w-prose whitespace-pre-wrap">{settings.body}</article>
        <Button type="button" variant="outline" disabled={pending} onClick={() => setDraft(undefined)}>{tr("Отменить правки", "Discard edits")}</Button>
      </details>}
      <RulesEditor key={JSON.stringify([settings.termsId, settings.fingerprint])}
        body={draft ?? settings.body ?? ""} onEdit={setDraft} pending={pending} approved={!!settings.economics}
        submit={body => {
          const callbacks = start("rules", publish.reset);
          if (callbacks) publish.mutate({ programId, body, termsFingerprint: settings.fingerprint,
            expectedTermsId: settings.termsId, confirmReviewedRules: true }, {
            ...callbacks, onSuccess: ({ termsId }) => {
              setDraft(undefined);
              setNotice({ section: "rules", text: `${tr("Опубликованная редакция", "Published edition")}: ${termsId}` });
              void query.refetch();
            },
          });
        }} />
      {feedback("rules")}
    </section>
    <section className={sectionClass}>
      <h2 className="text-base font-semibold">{tr("Привязать участника проекта", "Link a project participant")}</h2>
      <p>{tr("Только для физического лица. Укажите внутренний ID участника, а не внешний ID или почту. Привязка не выдаёт код.",
        "Individuals only. Use the internal participant ID, not an external ID or email. Linking does not issue a code.")}</p>
      <ProofForm owner userId={userId} disabled={pending} submit={(proof, participantId, clear) => {
        const callbacks = start("owner", verify.reset);
        if (callbacks) verify.mutate({ ...proof, participantId }, { ...callbacks, onSuccess: result => {
          clear();
          setNotice({ section: "owner", text: `${tr("Привязка подтверждена", "Ownership verified")}: ${result.participantId}` });
        } });
      }} />
      {feedback("owner")}
    </section>
    <section className={sectionClass}>
      <h2 className="text-base font-semibold">{tr("Подключить партнёра вручную", "Enroll a partner manually")}</h2>
      <p>{tr("Возвращает первый код программы или создаёт его. Для привязанного участника повторите исходное основание проверки. Партнёр принимает правила сам.",
        "Returns the first program code or creates one. For a linked participant use the original evidence. Partners must accept the rules themselves.")}</p>
      <ProofForm userId={userId} disabled={pending || !active} submit={(proof, _participantId, clear) => {
        const callbacks = start("referrer", enroll.reset);
        if (!callbacks) return;
        setIssued(undefined);
        enroll.mutate({ ...proof, programId }, { ...callbacks, onSuccess: result => {
          clear();
          setIssued(result);
          setCodeId(result.codeId);
        } });
      }} />
      {issued && <p role="status">{tr("Участник", "Participant")}: <code>{issued.participantId}</code> · {tr("Код", "Code")}: <strong>{issued.code}</strong> ({issued.isActive ? tr("включён", "enabled") : tr("выключен", "disabled")}) · ID: <code>{issued.codeId}</code></p>}
      {feedback("referrer")}
    </section>
    <section className={sectionClass}>
      <h2 className="text-base font-semibold">{tr("Управление кодом проекта", "Project code controls")}: <code>{projectId}</code></h2>
      <p>{tr("Действие применяется по ID кода в этом проекте, в том числе в других программах. История сохраняется. Включение не отменяет проверок доступности.",
        "The code ID can belong to any program in this project. History is preserved. Enabling a code does not bypass eligibility checks.")}</p>
      <CodeControls codeId={codeId} onEdit={setCodeId} pending={pending} submit={isActive => {
        const callbacks = start("code", changeCode.reset);
        if (callbacks) changeCode.mutate({ codeId, isActive }, { ...callbacks, onSuccess: result => {
          if (result.codeId === issued?.codeId) setIssued({ ...issued, isActive: result.isActive });
          setNotice({ section: "code", text: `${result.codeId}: ${result.isActive ? tr("включён", "enabled") : tr("выключен", "disabled")}` });
        } });
      }} />
      {feedback("code")}
    </section>
  </>;
}

function RulesEditor({ body, approved, pending, onEdit, submit }: {
  body: string; approved: boolean; pending: boolean; onEdit: (value: string) => void; submit: (value: string) => void;
}) {
  const [reviewedText, setReviewedText] = useState<string>();
  const reviewed = reviewedText === body;
  const text = body.trim();
  const valid = approved && !pending && text.length >= 200 && text.length <= 30000;
  return <form className="space-y-3" onSubmit={event => {
    event.preventDefault();
    if (valid && reviewed) { setReviewedText(undefined); submit(text); }
  }}>
    <Field id="partner-body" label={tr("Полный текст правил", "Full rules text")}
      hint={`${text.length} · ${tr("200–30 000 знаков без пробелов по краям", "200–30,000 characters after trimming")}`}>
      <Textarea id="partner-body" aria-describedby="partner-body-help" className="min-h-48 max-h-96" required
        value={body} disabled={pending} onChange={event => { setReviewedText(undefined); onEdit(event.target.value); }} />
    </Field>
    <p className="text-muted-foreground">{tr("Укажите организатора, реквизиты, кто может участвовать, условия начисления, сроки и порядок выплат, контакты и обязательные подтверждения.",
      "Specify the organizer, legal details, eligibility, rewards, payout timing and procedure, contacts and required confirmations.")}</p>
    <label className="flex items-start gap-2">
      <input id="review-partner-rules" type="checkbox" className={checkClass} checked={reviewed} required disabled={!valid}
        onChange={event => setReviewedText(event.target.checked ? body : undefined)} />
      {tr("Я проверил текст, данные организатора, период и соответствие показанным финансовым условиям. Разрешаю публикацию этой редакции.",
        "I reviewed this text, the organizer, dates and financial terms shown above. I authorize publication of this edition.")}
    </label>
    <Button id="publish-partner-rules" type="submit" disabled={!valid || !reviewed}>{tr("Опубликовать редакцию правил", "Publish rules")}</Button>
  </form>;
}

function ProofForm({ owner = false, userId, disabled, submit }: {
  owner?: boolean; userId: string; disabled: boolean; submit: (proof: Proof, participantId: string, clear: () => void) => void;
}) {
  const prefix = owner ? "link" : "enroll";
  const [participantId, setParticipantId] = useState("");
  const [ownerUserId, setOwnerUserId] = useState("");
  const [evidence, setEvidence] = useState("");
  const [verified, setVerified] = useState(false);
  const proof = evidence.trim();
  const valid = !disabled && userId !== ownerUserId && referralIdentifierSchema.safeParse(ownerUserId).success &&
    (!owner || referralIdentifierSchema.safeParse(participantId).success) && proof.length > 0 && proof.length <= 500;
  return <form className="space-y-3" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (!verified || !valid) return;
    setVerified(false);
    submit({ ownerUserId, evidence: proof, externalOwnershipVerified: true }, participantId, () => {
      setParticipantId("");
      setOwnerUserId("");
      setEvidence("");
    });
  }}>
    {owner && <Field id="link-participant" label={tr("ID участника", "Participant ID")}>
      <Input id="link-participant" value={participantId} disabled={disabled} required
        onChange={event => { setParticipantId(event.target.value); setVerified(false); }} />
    </Field>}
    <Field id={`${prefix}-account`} label={tr("ID аккаунта RefRef партнёра", "Partner’s RefRef account ID")}
      error={userId === ownerUserId ? tr("Нельзя подтвердить собственный аккаунт.", "You cannot verify your own account.") : undefined}>
      <Input id={`${prefix}-account`} disabled={disabled} value={ownerUserId} required
        onChange={event => { setOwnerUserId(event.target.value); setVerified(false); }} />
    </Field>
    <Field id={`${prefix}-proof`} label={tr("Основание проверки (1–500 знаков)", "Verification evidence (1–500 characters)")}>
      <Textarea id={`${prefix}-proof`} disabled={disabled} value={evidence} required
        onChange={event => { setEvidence(event.target.value); setVerified(false); }} />
    </Field>
    <label className="flex items-start gap-2">
      <input className={checkClass} type="checkbox" required checked={verified} disabled={!valid} onChange={event => setVerified(event.target.checked)} />
      {tr("Я независимо проверил, что аккаунт принадлежит этому человеку. Основание проверки нельзя заменить.",
        "I independently verified that this account belongs to this person. The evidence cannot be replaced.")}
    </label>
    <Button type="submit" variant="outline" disabled={!verified || !valid}>{owner ? tr("Подтвердить привязку", "Verify ownership") : tr("Подключить партнёра", "Enroll referrer")}</Button>
  </form>;
}

function CodeControls({ codeId, pending, onEdit, submit }: {
  codeId: string; pending: boolean; onEdit: (id: string) => void; submit: (isActive: boolean) => void;
}) {
  const [choice, setChoice] = useState<{ id: string; active: boolean }>();
  const disabled = pending || !referralIdentifierSchema.safeParse(codeId).success;
  return <div className="space-y-3">
    <Field id="partner-code-id" label={tr("ID кода (не промокод)", "Code ID (not the referral code)")}>
      <Input id="partner-code-id" value={codeId} autoComplete="off" disabled={pending}
        onChange={event => { setChoice(undefined); onEdit(event.target.value); }} />
    </Field>
    <div className="flex flex-wrap items-center gap-2">
      {choice && choice.id === codeId ? <>
        <p>{choice.active ? tr("Включить код", "Enable code") : tr("Выключить код", "Disable code")} <code>{codeId}</code>?</p>
        <Button disabled={disabled} onClick={() => { setChoice(undefined); submit(choice.active); }}>{tr("Подтвердить", "Confirm")}</Button>
        <Button variant="outline" disabled={pending} onClick={() => setChoice(undefined)}>{tr("Отмена", "Cancel")}</Button>
      </> : <>
        <Button variant="outline" disabled={disabled} onClick={() => setChoice({ id: codeId, active: true })}>{tr("Включить код", "Enable code")}</Button>
        <Button variant="outline" disabled={disabled} onClick={() => setChoice({ id: codeId, active: false })}>{tr("Выключить код", "Disable code")}</Button>
      </>}
    </div>
  </div>;
}
