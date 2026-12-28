import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { ConsoleRequest, ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { partnerCurrencySchema } from "@refref/api-contracts/v1";
import { defaultBrandColor, defaultWidgetConfig, legacyWidgetConfigSchema, partnerPercentPattern, partnerRewardPattern,
  validClassicVariable } from "@refref/types";
import { ClassicPresentation } from "@refref/ui/components/referral-widget/classic-presentation";
import { widgetImageUrl } from "@refref/ui/components/referral-widget/referral-widget-panel";
import { Button } from "@refref/ui/components/ui/button";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { formText } from "@refref/ui/lib/utils";
import { widgetThemeStyle } from "@refref/ui/lib/widget-theme";
import { config } from "../../lib/config";
import { useConsoleQuery, useUrlWorkspaceId } from "../../lib/console";
import { partnerMoney, tr } from "../../lib/partner-language";
import { inputStyle, ReadState, usePartnerAction } from "../partner/directory";
import { PartnerInstall } from "./partner-install";

type Project = { projectId: string; userId: string };
type Program = ConsoleResponse<"partner.get">;
type Update = ConsoleRequest<"partner.update">;
type Configure = ConsoleRequest<"partner.configure">;
type Currency = NonNullable<Configure["currency"]>;
type Patch = NonNullable<Update["widgetConfig"]>;
type Rule = Program["rules"][number];
const columns = "grid gap-3 sm:grid-cols-2";
const controls = "flex flex-wrap items-center gap-2";
const check = "size-4 accent-primary";
const currencies = partnerCurrencySchema.options;

export function PartnerCreate(props: Project & { catalog: ConsoleResponse<"partner.catalog"> }) {
  const workspaceId = useUrlWorkspaceId();
  const navigate = useNavigate();
  const action = usePartnerAction(props);
  const [creating, setCreating] = useState(false);
  const singleTaken = props.catalog.some(row => row.templateId === "single-sided");
  const doubleTaken = props.catalog.some(row => row.templateId === "double-sided");
  if (singleTaken && doubleTaken) return <p className="text-muted-foreground text-sm">
    {tr("Оба шаблона заняты, включая архив.", "Both partner templates are in use, including archived programs.")}</p>;
  if (!creating) return <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
    {tr("Новая партнёрская программа", "New partner program")}</Button>;
  return <form className="space-y-3 border-y py-4 text-sm" onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = formText(data, "name").trim();
    const templateId = data.get("templateId");
    if (!name || (templateId !== "single-sided" && templateId !== "double-sided")) return;
    void action.run("partner.create", { name, templateId }, ({ programId }) => {
      void navigate({ to: "/$workspaceId/$projectId/partners/$programId", params: { workspaceId, projectId: props.projectId, programId } });
    });
  }}>
    <fieldset disabled={action.busy} className={columns}>
      <label>{tr("Название программы", "Program name")}<input className={inputStyle} name="name" required maxLength={100} pattern=".*\S.*" /></label>
      <label>{tr("Шаблон", "Template")}<select className={inputStyle} name="templateId">
        {!singleTaken && <option value="single-sided">Single · {tr("Вознаграждение", "Referral reward")}</option>}
        {!doubleTaken && <option value="double-sided">Double · {tr("Скидка при оплате", "Checkout discount")}</option>}
      </select></label>
    </fieldset>
    <p>{tr("Один слот на шаблон, включая архив. Создание не запускает программу.", "One slot per template, including archived programs. Creation does not activate the program.")}</p>
    {action.notice}
    <div className={controls}>
      <Button type="submit" disabled={action.busy}>{tr("Создать программу", "Create partner program")}</Button>
      <Button type="button" variant="outline" disabled={action.busy} onClick={() => setCreating(false)}>{tr("Отмена", "Cancel")}</Button>
    </div>
  </form>;
}

export function PartnerEditor(props: Project & { programId: string }) {
  const { projectId, userId, programId } = props;
  const workspaceId = useUrlWorkspaceId();
  const navigate = useNavigate();
  const admin = useIsWorkspaceAdmin() === true;
  const query = useConsoleQuery("partner.get", { programId }, projectId, { expectedUserId: userId, staleTime: 0 });
  const action = usePartnerAction(props);
  const [step, setStep] = useState(0);
  const [saved, setSaved] = useState("");
  const program = query.data;
  if (query.error || !program || program.programId !== programId) return <ReadState query={query} />;
  const { revision, status, mode, templateId, widgetConfig } = program;
  const locked = status === "ended" || status === "archived";
  const busy = action.busy || query.isFetching;
  const steps = [tr("Бренд", "Brand"), tr("Награды", "Rewards"), tr("Дизайн", "Design"), tr("Установка", "Installation")];
  return <section className="space-y-4">
    <header className="space-y-1">
      <h1 className="text-xl font-semibold">{program.name}</h1>
      <p className="text-muted-foreground">{templateId} · {mode} · {status} · {tr("Версия", "Version")} {program.version}</p>
      {program.history && <details className="text-sm">
        <summary>{tr("История настройки", "Setup history")}</summary>
        <p>{program.history.installationComplete
          ? tr("Установка была отмечена как завершённая.", "Installation was marked complete.")
          : tr("Нет отметки о завершении установки.", "No installation completion recorded.")}</p>
        {program.history.referralReward && <p>{tr("Прежняя награда", "Historical referral reward")}:{" "}
          {program.history.referralReward.amount} {program.history.referralReward.currency}</p>}
        <p>{tr("История не подтверждает доставку и не задаёт текущие начисления.",
          "History does not confirm delivery or define current payouts.")}</p>
      </details>}
    </header>
    <div className="flex flex-wrap gap-1 border-b pb-2">
      {steps.map((label, index) => <Button key={index} size="sm" variant={step === index ? "default" : "ghost"}
        aria-pressed={step === index} disabled={action.busy} onClick={() => { setStep(index); setSaved(""); }}>{label}</Button>)}
    </div>
    {action.notice}
    {!action.busy && !action.notice && saved && <p role="status">{saved}</p>}
    <fieldset hidden={step !== 0} disabled={busy || locked}>
      <Brand program={program} save={(patch, done) => void action.run("partner.update", patch, () => {
        done(); setSaved(tr("Бренд сохранён.", "Brand saved.")); setStep(1);
      })} />
      {admin && !locked && <Button className="mt-4" variant="outline" size="sm" onClick={() => {
        if (window.confirm(tr("Отправить в архив? Неиспользованный черновик будет удалён. История сохраняется.",
          "Archive this program? An unused draft will be deleted. Existing history is retained.")))
          void action.run("partner.archive", { programId, revision }, () => {
            void navigate({ to: "/$workspaceId/$projectId/programs", params: { workspaceId, projectId } });
          });
      }}>{tr("В архив", "Archive partner program")}</Button>}
    </fieldset>
    <div hidden={step !== 1} className="space-y-4">
      {mode === "offer" ? <p>{tr("Условия предложения управляются отдельно.", "Offer terms are managed separately.")}</p> : <>
        {!admin && <p>{tr("Награды изменяет владелец или администратор.", "An owner or administrator can change rewards.")}</p>}
        {admin && <fieldset disabled={locked || busy || status === "paused"}>
          <Rewards program={program} save={(input, done) => void action.run("partner.configure", input, result => {
            done(); setSaved(tr("Награды сохранены.", "Rewards saved."));
            if (result.status !== "pending_approval") setStep(2);
          })} approve={input => void action.run("partner.approve", input, () => {
            setSaved(tr("Условия одобрены.", "Terms approved.")); setStep(2);
          })} />
        </fieldset>}
      </>}
    </div>
    <div hidden={step !== 2}>
      {widgetConfig && mode !== "offer" ? <Design active={step === 2} disabled={busy || locked} programId={programId}
        revision={revision} design={widgetConfig} save={(input, done) => void action.run("partner.update", input, () => {
          done(); setSaved(tr("Дизайн сохранён.", "Design saved."));
        })} /> : <p>{status === "pending_setup" ? tr("Сохраните бренд и награды для первого предпросмотра.",
          "Save the brand and rewards to generate the first preview.") : tr("Нет доступного классического дизайна. Проверьте конфигурацию программы.",
          "No classic design available. Check the program configuration.")}</p>}
    </div>
    {step === 3 && <PartnerInstall projectId={projectId} programId={programId} offer={mode === "offer"}
      serverTracking={program.serverTracking || status === "pending_approval" || templateId === "double-sided"} />}
  </section>;
}

type Save<T> = (input: T, done: () => void) => void;
function Brand({ program, save }: { program: Program; save: Save<Update> }) {
  const [draft, setDraft] = useState<{ revision: number; name: string; landingPageUrl: string; primaryColor: string }>();
  const current = draft ?? { revision: program.revision, name: program.name, landingPageUrl: program.brandConfig?.landingPageUrl ?? "",
    primaryColor: program.brandConfig?.primaryColor ?? defaultBrandColor };
  const { revision, name, landingPageUrl, primaryColor } = current;
  const brandChanged = primaryColor !== (program.brandConfig?.primaryColor ?? defaultBrandColor) ||
    landingPageUrl !== (program.brandConfig?.landingPageUrl ?? "");
  return <form className="space-y-3" onSubmit={event => {
    event.preventDefault();
    if (revision !== program.revision || !name.trim()) return;
    save({ programId: program.programId, revision, ...(name.trim() !== program.name && { name: name.trim() }),
      ...(brandChanged && { brandConfig: { landingPageUrl, primaryColor } }) }, () => setDraft(undefined));
  }}>
    <div className={columns}>
      <label>{tr("Название программы", "Program name")}<input name="name" required maxLength={100} pattern=".*\S.*" className={inputStyle}
        value={name} onChange={event => setDraft({ ...current, name: event.target.value })} /></label>
      <label>{tr("Цвет бренда", "Brand color")} (#RRGGBB)<input required pattern="#[0-9A-Fa-f]{6}" className={inputStyle}
        value={primaryColor} onChange={event => setDraft({ ...current, primaryColor: event.target.value })} /></label>
    </div>
    <label className="block">{tr("Целевая страница", "Landing page")}<input type="url" required={brandChanged} pattern="https?://.+" className={inputStyle}
      value={landingPageUrl} onChange={event => setDraft({ ...current, landingPageUrl: event.target.value })} /></label>
    <p className="text-muted-foreground">{tr("Используйте доверенный адрес проекта без refcode, личных данных или токенов.",
      "Use an approved project URL without refcode, personal details or tokens.")}</p>
    <SaveControls stale={revision !== program.revision} changed={brandChanged || name.trim() !== program.name}
      submit={tr("Сохранить бренд", "Save brand")} discard={() => setDraft(undefined)} />
  </form>;
}

function SaveControls({ stale, changed, submit, discard, reset }: {
  stale: boolean; changed: boolean; submit: string; discard: () => void; reset?: string;
}) {
  return <div className={controls}>
    {stale && <p role="alert">{tr("Программа изменилась. Отмените правки и проверьте новую версию.",
      "The program changed. Discard these edits and review the new version.")}</p>}
    <Button type="submit" disabled={stale || !changed}>{submit}</Button>
    <Button type="button" variant="outline" onClick={discard}>{reset ?? tr("Отменить правки", "Discard changes")}</Button>
  </div>;
}

type Rate = { enabled: boolean; value: string; valueType: "fixed" | "percentage"; currency: Currency };
type Terms = {
  revision: number; server: boolean; firstPaidOnly: boolean; basis: "base_amount" | "payable_amount";
  cash: Rate; discount: Rate; coupon: Rate; minimum: string; days: string; start: string; end: string;
};
function template(program: Program, coupon?: Rule): Terms {
  const { rewardConfig, period, currency, revision, mode, status, templateId } = program;
  const signup = coupon?.config.reward;
  const cash = program.rules.some(rule => rule.origin === "template" && rule.isActive && rule.type === "referrer_purchase_reward")
    ? rewardConfig?.referrer : undefined;
  const discount = rewardConfig?.referee;
  const unit = currency ?? "USD";
  return {
    revision, server: mode === "frozen" || program.serverTracking || templateId === "double-sided" || status === "pending_approval",
    firstPaidOnly: rewardConfig?.firstPaidOnly ?? false, basis: program.basis ?? "payable_amount",
    cash: { enabled: !!cash, value: String(cash?.value ?? ""), valueType: cash?.valueType ?? "fixed", currency: cash?.currency ?? unit },
    discount: { enabled: !!discount, value: String(discount?.value ?? ""), valueType: discount?.valueType ?? "percentage", currency: discount?.currency ?? unit },
    coupon: { enabled: !!signup, value: String(signup?.amount ?? ""), valueType: signup?.unit === "percent" ? "percentage" : "fixed",
      currency: currencies.find(currency => currency === signup?.currency) ?? unit },
    minimum: String(discount?.minPurchaseAmount ?? ""), days: String(discount?.validityDays ?? ""),
    start: period.startDate?.replace(/Z$/, "") ?? "", end: period.endDate?.replace(/Z$/, "") ?? "",
  };
}

function RateFields({ label, id, rate, change }: {
  label: string; id: string; rate: Rate; change: (rate: Rate) => void;
}) {
  return <fieldset className="space-y-2">
    <legend className="font-medium"><label className={controls}><input type="checkbox" id={`${id}-enabled`} className={check}
      checked={rate.enabled} onChange={e => change({ ...rate, enabled: e.target.checked })} />{label}</label></legend>
    {rate.enabled && <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <label className="col-span-2 sm:col-span-1">{tr("Ставка", "Rate")}
        <input id={`${id}-value`} className={inputStyle} inputMode="decimal" required value={rate.value}
          onChange={e => change({ ...rate, value: e.target.value })} /></label>
      <label>{tr("Тип", "Type")}<select className={inputStyle} value={rate.valueType}
        onChange={e => change({ ...rate, valueType: e.target.value === "fixed" ? "fixed" : "percentage" })}>
        <option value="fixed">{tr("Сумма", "Fixed")}</option><option value="percentage">%</option>
      </select></label>
      <label>{tr("Валюта", "Currency")}<select className={inputStyle} value={rate.currency}
        onChange={e => change({ ...rate, currency: partnerCurrencySchema.parse(e.target.value) })}>
        {currencies.map(currency => <option key={currency}>{currency}</option>)}
      </select></label>
    </div>}
  </fieldset>;
}

function valid(value: string, type: Rate["valueType"]) {
  const pattern = type === "fixed" ? partnerRewardPattern : partnerPercentPattern;
  return pattern.test(value) && Number(value) > 0;
}
function changedRate(next: Rate, old: Rate) {
  return next.enabled !== old.enabled || next.enabled && (next.valueType !== old.valueType ||
    Number(next.value) !== Number(old.value) || next.currency !== old.currency);
}

type Approve = (input: ConsoleRequest<"partner.approve">) => void;

function Rewards({ program, save, approve }: { program: Program; save: Save<Configure>; approve: Approve }) {
  const [draft, setDraft] = useState<Terms>();
  const [error, setError] = useState("");
  const active = program.rules.filter(rule => rule.isActive);
  const coupons = active.filter(rule => rule.type === "referee_signup_discount" && rule.origin === "template");
  const signup = coupons[0]?.config.reward;
  const double = program.templateId === "double-sided";
  if (active.some(rule => rule.origin === "unresolved") || coupons.length > 1 || (coupons.length &&
    (!signup || signup.type !== "discount" || !["percent", "fixed"].includes(signup.unit ?? "") ||
      !currencies.some(currency => currency === signup.currency))))
    return <p role="alert">{tr("Сначала проверьте происхождение и единицы импортированных правил.",
      "Reconcile the origin and units of imported rules before changing rewards.")}</p>;
  const original = template(program, coupons[0]);
  const current = draft ?? original;
  const { revision, cash, coupon, discount, minimum, days, server, firstPaidOnly, basis, start, end } = current;
  const update = (patch: Partial<Terms>) => { setDraft({ ...current, ...patch }); setError(""); };
  const reset = () => { setDraft(undefined); setError(""); };
  const cashChange = changedRate(cash, original.cash) || (cash.enabled && firstPaidOnly !== original.firstPaidOnly);
  const couponChange = !server && changedRate(coupon, original.coupon);
  const discountChange = double && (changedRate(discount, original.discount) ||
    discount.enabled && (minimum !== original.minimum || days !== original.days));
  const custom = active.filter(rule => rule.origin === "custom");
  const stack = custom.filter(({ config }) =>
    (cashChange && cash.enabled && config.trigger?.event === "purchase" && config.participantType === "referrer" && config.reward?.type === "cash") ||
    (couponChange && coupon.enabled && config.trigger?.event === "signup" && config.participantType === "referee" && config.reward?.type === "discount"));
  const excluded = server ? active.filter(({ config }) => config.reward?.type !== "cash" ||
    config.trigger?.event !== "purchase" || config.participantType !== "referrer") : [];
  const customCash = custom.filter(rule => rule.config.reward?.type === "cash" && !excluded.includes(rule));
  const hasCash = cash.enabled || customCash.length > 0;
  const needsBrand = program.status === "pending_setup" && !program.brandConfig;
  return <><form className="space-y-4" onSubmit={event => {
    event.preventDefault();
    if (revision !== program.revision || needsBrand) return;
    const rates = [cash, ...(double ? [discount] : server ? [] : [coupon])];
    if (rates.some(rate => rate.enabled && !valid(rate.value, rate.valueType)) ||
      (discount.enabled && ((minimum && !valid(minimum, "fixed")) || (days && (!/^[1-9]\d*$/.test(days) || Number(days) > 100_000_000)))))
      return setError(tr("Введите положительную сумму до 99999999.99 (2 знака), процент до 100 (6 знаков) и целые дни.",
        "Use positive amounts up to 99999999.99 (2 decimals), percentages up to 100 (6 decimals), and whole days."));
    if (server && cash.enabled && discount.enabled && cash.currency !== discount.currency)
      return setError(tr("Выберите одну валюту для оплаты.", "Use one currency for checkout."));
    const effectiveStart = start || original.start, effectiveEnd = end || original.end;
    if (double && discount.enabled && days && !effectiveStart)
      return setError(tr("Укажите начало программы (UTC) для скидки с ограниченным сроком.",
        "Set a UTC start date for a time-limited discount."));
    if (effectiveStart && effectiveEnd && Date.parse(`${effectiveStart}Z`) >= Date.parse(`${effectiveEnd}Z`))
      return setError(tr("Конец должен быть позже начала.", "End must be after start."));
    const input: Configure = { programId: program.programId, revision, serverTracking: server };
    if (cashChange) input.cash = cash.enabled ? { value: Number(cash.value), currency: cash.currency, valueType: cash.valueType } : null;
    if (couponChange) input.signupDiscount = coupon.enabled ? { type: "discount", currency: coupon.currency,
      amount: Number(coupon.value), unit: coupon.valueType === "percentage" ? "percent" : "fixed" } : null;
    if (server) {
      input.firstPaidOnly = firstPaidOnly;
      const customCurrency = currencies.find(value => value === customCash[0]?.config.reward?.currency);
      input.currency = cash.enabled ? cash.currency : discount.enabled ? discount.currency : customCurrency ?? program.currency ?? cash.currency;
      input.basis = hasCash ? basis : null;
      if (discountChange) input.discount = discount.enabled ? { valueType: discount.valueType, value: Number(discount.value),
        currency: discount.currency, ...(minimum && { minPurchaseAmount: Number(minimum) }), ...(days && { validityDays: Number(days) }) } : null;
    }
    if (start && start !== original.start) input.startDate = new Date(`${start}Z`).toISOString();
    if (end && end !== original.end) input.endDate = new Date(`${end}Z`).toISOString();
    if (stack.length) input.stackIds = stack.map(rule => rule.id);
    if (excluded.length) input.excludedIds = excluded.map(rule => rule.id);
    save(input, reset);
  }}>
    {needsBrand && <p>{tr("Сначала сохраните бренд.", "Save the brand first.")}</p>}
    {!original.server && <label className={controls}><input className={check} type="checkbox" checked={server}
      onChange={e => update({ server: e.target.checked })} />{tr("Серверная оплата с отдельным одобрением", "Server checkout with separate approval")}</label>}
    <RateFields id="cash" label={tr("Комиссия за покупку", "Purchase commission")} rate={cash} change={cash => update({ cash })} />
    {!!customCash.length && <div className="space-y-1">
      <p>{tr("Самостоятельные правила сохраняются. Проверьте сумму всех комиссий.", "Custom rules remain active. Review the combined commission.")}</p>
      {customCash.map(({ id, name, config }) => <p key={id}>{name} ({id}) · {config.trigger?.event} · {config.participantType} ·
        {config.reward?.amount}{config.reward?.unit === "percent" ? "%" : ""} {config.reward?.currency}</p>)}
    </div>}
    {!server && <>
      <RateFields id="coupon" label={tr("Купон приглашённому при регистрации", "Signup coupon for the invited customer")} rate={coupon} change={coupon => update({ coupon })} />
      <p className="text-muted-foreground">{tr("В веб-версии купон действует 30 дней. Минимум покупки 50 — только для процентов. Это не автоматическая скидка при оплате.",
        "Web coupons last 30 days. Only percentage coupons have a minimum purchase of 50. This does not automatically change the checkout price.")}</p>
    </>}
    {double && <>
      <RateFields id="discount" label={tr("Скидка покупателю при оплате", "Buyer discount at checkout")} rate={discount} change={discount => update({ discount })} />
      {discount.enabled && <div className={columns}>
        <label>{tr("Минимальная покупка", "Minimum purchase")}<input className={inputStyle} inputMode="decimal" value={minimum} onChange={e => update({ minimum: e.target.value })} /></label>
        <label>{tr("Дней от начала программы", "Days from program start")}<input className={inputStyle} inputMode="numeric" value={days} onChange={e => update({ days: e.target.value })} /></label>
      </div>}
    </>}
    {server && <>
      <label className={controls}><input className={check} type="checkbox" checked={firstPaidOnly}
        onChange={e => update({ firstPaidOnly: e.target.checked })} />{tr("Только первая оплата", "First payment only")}</label>
      {hasCash && <label className="block">{tr("База комиссии", "Commission basis")}<select className={inputStyle} value={basis}
        onChange={e => update({ basis: e.target.value === "base_amount" ? "base_amount" : "payable_amount" })}>
        <option value="base_amount">{tr("До скидки", "Before discount")} (base_amount)</option>
        <option value="payable_amount">{tr("К оплате", "After discount")} (payable_amount)</option>
      </select></label>}
    </>}
    <div className={columns}>
      <label>{tr("Начало", "Start")} (UTC)<input id="program-start" className={inputStyle} type="datetime-local" step="0.001" value={start} onChange={e => update({ start: e.target.value })} /></label>
      <label>{tr("Конец", "End")} (UTC)<input className={inputStyle} type="datetime-local" step="0.001" value={end} onChange={e => update({ end: e.target.value })} /></label>
    </div>
    <p className="text-muted-foreground">{tr("Пустые даты сохраняют прежние границы. Изменение условий требует нового одобрения для серверной оплаты.",
      "Blank dates keep the existing boundaries. Changed server checkout terms require fresh approval.")}</p>
    {stack.map(rule => <label key={`stack:${rule.id}`} className={controls}><input type="checkbox" className={check} required />
      {tr("Начислять дополнительно к правилу", "Stack with rule")} {rule.name} ({rule.id})</label>)}
    {excluded.map(rule => <label key={`exclude:${rule.id}`} className={controls}><input type="checkbox" className={check} required />
      {tr("Отключить несовместимое правило", "Retire incompatible rule")} {rule.name} ({rule.id})</label>)}
    {error && <p role="alert" className="text-danger">{error}</p>}
    <SaveControls stale={revision !== program.revision} changed={!needsBrand && (!!draft || program.status === "pending_setup")}
      submit={tr("Сохранить награды", "Save rewards")} discard={reset} />
  </form>
  {program.status === "pending_approval" && <Approval program={program} save={approve} dirty={!!draft}
    key={JSON.stringify([program.reviewFingerprint, program.termsFingerprint, program.period, !!draft])} />}
  </>;
}

function Approval({ program, save, dirty }: { program: Program; save: Approve; dirty: boolean }) {
  const [confirmed, setConfirmed] = useState(false);
  const { programId, revision, version, period, currency, basis, termsFingerprint, reviewFingerprint, rewardConfig } = program;
  if (!currency || !rewardConfig) return <p role="alert">{tr("Сначала проверьте условия.", "Review the terms first.")}</p>;
  const discount = rewardConfig.referee;
  return <form className="space-y-3 border-t pt-4" onChange={event => setConfirmed(event.currentTarget.checkValidity())} onSubmit={event => {
    event.preventDefault();
    if (dirty || !confirmed) return;
    setConfirmed(false);
    // Never carry either confirmation over a refusal, even if the server
    // returns the same revision (e.g. an invalid effective rule).
    event.currentTarget.reset();
    save({ programId, revision, version, reviewedPeriod: period, currency, basis, termsFingerprint, reviewFingerprint,
      calculationVersion: 1, edgeExamplesApproved: true, ownershipPolicyVerified: true });
  }}>
    <h3 className="font-semibold">{tr("Одобрение сохранённых условий", "Review saved terms")} · v{version}</h3>
    <p>{period.startDate ?? "—"} – {period.endDate ?? "—"} · {currency} · {basis ?? "—"} · {rewardConfig.firstPaidOnly
      ? tr("Первая оплата", "First payment only") : tr("Каждая оплата", "Every payment")}</p>
    {program.rules.filter(rule => rule.isActive).map(({ id, name, config }) => <p key={id}>{name} ({id}): {config.reward
      ? `${config.reward.amount}${config.reward.unit === "percent" ? "%" : ` ${config.reward.currency ?? currency}`}`
      : partnerMoney(config.amountMinor == null ? null : BigInt(config.amountMinor), currency)}</p>)}
    {discount && <p>{tr("Скидка", "Discount")}: {discount.value}{discount.valueType === "percentage" ? "%" : ` ${discount.currency}`} ·
      {tr(" Минимум", " Minimum")}: {discount.minPurchaseAmount == null ? "—" : `${discount.minPurchaseAmount} ${discount.currency}`} ·
      {tr(" Дней от начала программы", " Days from program start")}: {discount.validityDays ?? "—"}</p>}
    <p>{tr("Условия", "Terms")}: <code>{termsFingerprint}</code><br />{tr("Редакция", "Review")}: <code>{reviewFingerprint}</code></p>
    {dirty && <p role="status">{tr("Сохраните или отмените правки перед одобрением.", "Save or discard changes before approval.")}</p>}
    <label className={controls}><input type="checkbox" required disabled={dirty} className={check} />{tr("Подтверждаю расчёт v1 в минимальных единицах", "I approve v1 rounding in minor units")}: 1×50%→1, 3×50%→2, 101×2.5%→3</label>
    <label className={controls}><input type="checkbox" required disabled={dirty} className={check} />{tr("Проверена политика владения", "I verified the ownership policy")}</label>
    <Button type="submit" disabled={dirty || !confirmed}>{tr("Одобрить условия", "Approve saved terms")}</Button>
  </form>;
}

const colors = ["--primary", "--primary-foreground", "--secondary", "--secondary-foreground", "--muted", "--muted-foreground"];
const defaults: Record<string, unknown> = { ...widgetThemeStyle(defaultWidgetConfig.theme, "light") };
const platforms: Record<string, string> = { facebook: "Facebook", twitter: "X (Twitter)", linkedin: "LinkedIn", whatsapp: "WhatsApp",
  email: "Email", instagram: "Instagram", telegram: "Telegram" };
function Design({ programId, revision, design, disabled, active, save }: {
  programId: string; revision: number; design: NonNullable<Program["widgetConfig"]>;
  disabled: boolean; active: boolean; save: Save<Update>;
}) {
  const [draft, setDraft] = useState<{ revision: number; patch: Patch }>();
  const [open, setOpen] = useState(false);
  const patch = draft?.patch ?? {};
  const flags = patch.enabledPlatforms ?? design.enabledPlatforms;
  // The wire preserves channel order; the Classic preview needs its decoded flags.
  const enabledPlatforms = useMemo(() => legacyWidgetConfigSchema.shape.enabledPlatforms.parse(flags), [flags]);
  const current = { ...design, ...patch, enabledPlatforms, referralLink: "",
    cssVariables: { ...design.cssVariables, ...patch.cssVariables } };
  const stale = !!draft && draft.revision !== revision;
  const invalid = Object.entries(patch.cssVariables ?? {}).filter(([key, value]) => !validClassicVariable(key, value));
  const badLogo = !!patch.logoUrl && !widgetImageUrl(patch.logoUrl);
  function update<K extends keyof Patch>(key: K, value: Patch[K]) {
    const next = { ...patch };
    if (value === undefined || value === design[key]) delete next[key];
    else next[key] = value;
    setDraft(Object.keys(next).length ? { revision: draft?.revision ?? revision, patch: next } : undefined);
  }
  function color(key: string) {
    const fallback = defaults[key];
    return design.cssVariables?.[key] ?? (key === "--primary" ? design.cssVariables?.["--widget-primary"] : undefined)
      ?? (typeof fallback === "string" ? fallback : undefined);
  }
  return <div className="space-y-4">
    <form onSubmit={event => {
      event.preventDefault();
      if (!draft || stale || badLogo || invalid.length) return;
      save({ programId, revision, widgetConfig: patch }, () => setDraft(undefined));
    }}>
      <fieldset className="space-y-4" disabled={disabled}>
        <div className={columns}>
          <label>{tr("Положение", "Position")}<select className={inputStyle} value={current.position}
            onChange={e => update("position", legacyWidgetConfigSchema.shape.position.parse(e.target.value))}>
            <option value="top-left">{tr("Верхний левый", "Top left")}</option><option value="top-right">{tr("Верхний правый", "Top right")}</option>
            <option value="bottom-left">{tr("Нижний левый", "Bottom left")}</option><option value="bottom-right">{tr("Нижний правый", "Bottom right")}</option>
          </select></label>
          <label>{tr("Значок", "Icon")}<select className={inputStyle} value={current.icon}
            onChange={e => update("icon", legacyWidgetConfigSchema.shape.icon.parse(e.target.value))}>
            {legacyWidgetConfigSchema.shape.icon.options.map(icon => <option key={icon}>{icon}</option>)}
          </select></label>
          {([ ["triggerText", tr("Текст кнопки", "Button text")], ["productName", tr("Название продукта", "Product name")],
            ["title", tr("Заголовок", "Title")], ["subtitle", tr("Подзаголовок", "Subtitle")],
            ["logoUrl", tr("Адрес логотипа", "Logo URL")], ["shareMessage", tr("Сообщение с {productName}", "Message with {productName}")] ] as const)
            .map(([key, label]) => <label key={key}>{label}<input className={inputStyle} id={`classic-${key}`} value={current[key]}
              onChange={e => update(key, e.target.value)} /></label>)}
        </div>
        {badLogo && <p role="alert">{tr("Введите адрес из хранилища этой установки или очистите поле.", "Use an image from this installation’s assets or clear the field.")}</p>}
        <fieldset className={controls}>
          <legend className="mb-2 font-medium">{tr("Поделиться", "Sharing channels")}</legend>
          {Object.entries(flags).map(([key, checked]) => <label key={key} className={controls}>
            <input type="checkbox" className={check} checked={checked} onChange={e => {
              const next = { ...flags, [key]: e.target.checked };
              update("enabledPlatforms", Object.entries(next).some(([name, value]) => value !== design.enabledPlatforms[name]) ? next : undefined);
            }} />{platforms[key]}</label>)}
        </fieldset>
        <fieldset className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <legend className="mb-2 font-medium">{tr("Цвета виджета", "Widget colors")}</legend>
          {colors.map(key => <label key={key}>{key}<input className={inputStyle} value={patch.cssVariables?.[key] ?? color(key)}
            aria-invalid={invalid.some(([name]) => name === key)} onChange={e => {
              const variables = { ...patch.cssVariables };
              if (e.target.value === color(key)) delete variables[key];
              else variables[key] = e.target.value;
              update("cssVariables", Object.keys(variables).length ? variables : undefined);
            }} /></label>)}
        </fieldset>
        {!!invalid.length && <p role="alert">{tr("Проверьте значения цветов.", "Check the color values.")}</p>}
        <SaveControls changed={!!draft && !badLogo && !invalid.length} stale={stale} submit={tr("Сохранить дизайн", "Save design")}
          discard={() => setDraft(undefined)} reset={tr("Отменить дизайн", "Discard design")} />
      </fieldset>
    </form>
    {active && <>
      <div className={controls}>
        <Button type="button" variant="outline" onClick={() => setOpen(!open)}>{open ? tr("Закрыть предпросмотр", "Close preview") : tr("Открыть предпросмотр", "Open preview")}</Button>
        <span className="text-muted-foreground">{tr("Пример, отправка отключена:", "Example only, sharing disabled:")} <code>{config.partnerOrigin}/r/{"{refcode}"}</code></span>
      </div>
      <div className="bg-muted/40 relative isolate min-h-96 rounded-lg border p-3 [transform:translateZ(0)]">
        <ClassicPresentation preview config={current} isOpen={open} onOpenChange={setOpen} />
      </div>
    </>}
  </div>;
}
