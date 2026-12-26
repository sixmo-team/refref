import { useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { ConsoleRequest, ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { Button } from "@refref/ui/components/ui/button";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { useConsoleQuery, useUrlWorkspaceId } from "../../lib/console";
import { formatPartnerDate, tr } from "../../lib/partner-language";
import { inputStyle, linkStyle, partnerMoney, ReadState, usePartnerAction } from "./directory";

type Program = ConsoleResponse<"partner.get">;
type Rule = Program["rules"][number];
type Fields = Omit<ConsoleRequest<"partner.ruleCreate">, "programId" | "revision">;
type Scope = { programId: string; projectId: string; userId: string };

function RuleForm({ rule, save, cancel }: { rule?: Rule; save: (fields: Fields, termsEdited: boolean) => void; cancel: () => void }) {
  const termsEdited = useRef(false);
  const config = rule?.config;
  const reward = config?.reward;
  const [discount, setDiscount] = useState(reward?.type === "discount");
  return <form className="grid gap-3 border-y py-4 sm:grid-cols-2" autoComplete="off" onChange={event => {
    const field = event.target;
    if ((field instanceof HTMLInputElement || field instanceof HTMLSelectElement) &&
        !["ruleName", "description", "ruleType", "active", "priority"].includes(field.name)) termsEdited.current = true;
  }} onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = (key: string) => String(form.get(key) ?? "");
    const optionalNumber = (key: string) => value(key) === "" ? undefined : Number(value(key));
    const firstPaidOnly = form.has("firstPaidOnly");
    save({ name: value("ruleName"), description: value("description") || (rule?.description ? "" : undefined),
      type: value("ruleType"), priority: Number(value("priority")), isActive: form.has("active"),
      config: { schemaVersion: 1, trigger: { event: value("trigger") },
        participantType: value("side") === "referrer" ? "referrer" : "referee",
        conditions: firstPaidOnly || config?.conditions ? { firstPaidOnly } : undefined,
        reward: { type: discount ? "discount" : "cash", amount: Number(value("amount")),
          unit: value("unit") === "percent" ? "percent" : value("unit") === "fixed" ? "fixed" : undefined,
          currency: value("currency") || undefined,
          minPurchaseAmount: optionalNumber("minPurchaseAmount"), validityDays: optionalNumber("validityDays") },
      } }, termsEdited.current);
  }}>
    <label>{tr("Название", "Name")}<input className={inputStyle} name="ruleName" required maxLength={100} defaultValue={rule?.name} /></label>
    <label>{tr("Описание", "Description")}<input className={inputStyle} name="description" defaultValue={rule?.description ?? ""} /></label>
    <label>{tr("Тип правила", "Rule type")}<input className={inputStyle} name="ruleType" required defaultValue={rule?.type ?? "welcome_bonus"} /></label>
    <label>{tr("Событие", "Trigger event")}<input className={inputStyle} name="trigger" required defaultValue={config?.trigger?.event ?? "signup"} /></label>
    <label>{tr("Получатель", "Recipient")}<select className={inputStyle} name="side" defaultValue={config?.participantType ?? "referee"}>
      <option value="referee">{tr("Приглашённый", "Referred customer")}</option><option value="referrer">{tr("Партнёр", "Referrer")}</option>
    </select></label>
    <label>{tr("Приоритет", "Priority")}<input className={inputStyle} name="priority" type="number" required min={0} max={2147483647} defaultValue={rule?.priority ?? 0} /></label>
    <label>{tr("Награда", "Reward")}<select className={inputStyle} name="rewardType" value={discount ? "discount" : "cash"} onChange={event => setDiscount(event.target.value === "discount")}>
      <option value="cash">{tr("Деньги", "Cash")}</option><option value="discount">{tr("Скидка", "Discount")}</option>
    </select></label>
    <label>{tr("Расчёт", "Calculation")}<select className={inputStyle} name="unit" defaultValue={reward?.unit ?? (rule ? "" : "fixed")}>
      {rule && !reward?.unit && <option value="">{tr("Не задан", "Unspecified")}</option>}
      <option value="fixed">{tr("Фиксированная сумма", "Fixed")}</option><option value="percent">{tr("Процент", "Percent")}</option>
    </select></label>
    <label>{tr("Сумма или процент", "Amount or percent")}<input className={inputStyle} name="amount" type="number" step="any" required defaultValue={reward?.amount} /></label>
    <label>{tr("Валюта", "Currency")}<input className={inputStyle} name="currency" defaultValue={reward?.currency ?? (rule ? "" : "USD")} /></label>
    {discount && <>
      <label>{tr("Минимальная покупка", "Minimum purchase")}<input className={inputStyle} name="minPurchaseAmount" type="number" step="any" defaultValue={reward?.minPurchaseAmount} /></label>
      <label>{tr("Срок в днях", "Validity in days")}<input className={inputStyle} name="validityDays" type="number" min="1" defaultValue={reward?.validityDays} /></label>
      <p className="sm:col-span-2">{tr("Для ручного события V1 купон действует 30 дней; минимум для процентного купона — 50.",
        "Manual V1 events issue 30-day coupons. Percentage coupons require a minimum purchase of 50.")}</p>
    </>}
    <label><input type="checkbox" name="firstPaidOnly" defaultChecked={config?.conditions?.firstPaidOnly} /> {tr("Только первая оплата (не начисляется V1)", "First payment only (not issued by V1)")}</label>
    <label><input type="checkbox" name="active" defaultChecked={rule ? rule.isActive === true : true} /> {tr("Включено", "Active")}</label>
    <div className="flex gap-2 sm:col-span-2">
      <Button type="submit">{tr("Сохранить правило", "Save rule")}</Button>
      <Button type="button" variant="outline" onClick={cancel}>{tr("Отмена", "Cancel")}</Button>
    </div>
  </form>;
}

export function PartnerRules(props: Scope) {
  const { projectId, userId, programId } = props;
  const admin = useIsWorkspaceAdmin() === true;
  const program = useConsoleQuery("partner.get", { programId }, projectId, { expectedUserId: userId, staleTime: 0 });
  const action = usePartnerAction(props);
  const [editing, setEditing] = useState<{ revision: number; rule?: Rule }>();
  const data = program.data;
  if (!data || program.error) return <ReadState query={program} />;
  const { revision, rules, rewardConfig } = data;
  const editable = admin && data.mode === "classic" && ["active", "pending_setup"].includes(data.status) &&
    !data.serverTracking && !rewardConfig?.firstPaidOnly && !(data.templateId === "double-sided" && rewardConfig);
  const scope = { programId, revision };
  const form = editing?.revision === revision ? editing : undefined;
  // The evaluator applies the highest priority first, with nulls first.
  // Stable sorting preserves the server's ID order for equal priorities.
  const ordered = rules.toSorted((a, b) => (b.priority ?? Infinity) - (a.priority ?? Infinity));
  const convert = (rule?: Rule) => rule?.origin !== "template" || window.confirm(tr(
    "Сделать правило самостоятельным? Настройки шаблона больше не будут его менять.",
    "Convert this rule to custom? The template will no longer update it."));
  return <section className="space-y-3 border-t pt-4">
    <h2 className="text-base font-semibold">{tr("Правила наград", "Reward rules")} · {data.name}</h2>
    {action.notice}
    <fieldset className="space-y-3" disabled={action.busy || program.isFetching}>
      {editable && !form && <Button size="sm" variant="outline" onClick={() => setEditing({ revision })}>{tr("Добавить правило", "Add rule")}</Button>}
      {editable && form && <RuleForm key={revision} rule={form.rule} cancel={() => setEditing(undefined)} save={(fields, termsEdited) => {
        const close = () => setEditing(undefined);
        const rule = form.rule;
        if (!rule) return void action.run("partner.ruleCreate", { ...scope, ...fields }, close);
        const patch: Partial<Fields> = {};
        if (fields.name !== rule.name) patch.name = fields.name;
        if (fields.description !== (rule.description ?? undefined)) patch.description = fields.description;
        if (fields.type !== rule.type) patch.type = fields.type;
        if (fields.isActive !== (rule.isActive === true)) patch.isActive = fields.isActive;
        if (fields.priority !== (rule.priority ?? 0)) patch.priority = fields.priority;
        if (termsEdited) patch.config = fields.config;
        if (!Object.keys(patch).length) return close();
        if (convert(rule)) void action.run("partner.ruleUpdate", { ...scope, id: rule.id, ...patch }, close);
      }} />}
      {!ordered.length && <p>{tr("Нет правил.", "No rules yet.")}</p>}
      <form key={revision} className="space-y-3" onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const changed = ordered.filter(rule => rule.origin !== "unresolved" && values.get(`order:${rule.id}`) && Number(values.get(`order:${rule.id}`)) !== rule.priority);
        if (!changed.length || !changed.every(convert)) return;
        void action.run("partner.ruleReorder", { ...scope, ruleOrders: changed.map(rule => ({ ruleId: rule.id, priority: Number(values.get(`order:${rule.id}`)) })) });
      }}>
        <ol className="divide-y">{ordered.map(rule => {
          const { config, id, name, isActive, origin } = rule;
          const reward = config.reward;
          const change = editable && !form && origin !== "unresolved";
          return <li className="space-y-1 py-3" key={id}>
            <h3 className="font-medium">{name} · {origin} · {isActive ? tr("Включено", "Active") : tr("Выключено", "Inactive")}</h3>
            <p>{rule.type} · {config.trigger?.event ?? "—"} · {config.participantType ?? "—"} · {reward
              ? `${reward.type} ${reward.amount}${reward.unit === "percent" ? "%" : ""} ${reward.currency ?? ""}`
              : partnerMoney(config.amountMinor == null ? null : BigInt(config.amountMinor), data.currency)}</p>
            <p>{tr("Приоритет", "Priority")}: {rule.priority ?? "—"} · {config.conditions?.firstPaidOnly ? tr("Первая оплата", "First payment only") : tr("Любое совпадение", "Every match")}</p>
            {rule.description && <p>{rule.description}</p>}
            {reward?.minPurchaseAmount != null && <p>{tr("Минимальная покупка", "Minimum purchase")}: {reward.minPurchaseAmount}</p>}
            {reward?.validityDays != null && <p>{tr("Срок в днях", "Validity in days")}: {reward.validityDays}</p>}
            {change && <div className="flex flex-wrap items-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setEditing({ revision, rule })}>{tr("Изменить", "Edit")} {name}</Button>
              <Button type="button" variant="outline" size="sm" onClick={() => convert(rule) && void action.run("partner.ruleToggle", { ...scope, id })}>
                {isActive ? tr("Выключить", "Disable") : tr("Включить", "Enable")}</Button>
              {isActive && <Button type="button" variant="outline" size="sm" onClick={() => {
                if (convert(rule) && window.confirm(tr("Отключить правило и сохранить историю?", "Retire this rule and keep its history?")))
                  void action.run("partner.ruleRemove", { ...scope, id });
              }}>{tr("Удалить", "Retire")}</Button>}
              <label className="max-w-36">{tr("Приоритет", "Priority")}<input className={inputStyle} aria-label={`${tr("Приоритет", "Priority")} ${name}`}
                type="number" min={0} max={2147483647} name={`order:${id}`} defaultValue={rule.priority ?? ""} /></label>
            </div>}
          </li>;
        })}</ol>
        {editable && !form && ordered.some(rule => rule.origin !== "unresolved") && <Button size="sm" type="submit">{tr("Сохранить приоритеты", "Save priorities")}</Button>}
      </form>
    </fieldset>
  </section>;
}

export function PartnerBreakdown({ userId, projectId, programId }: Scope) {
  const workspaceId = useUrlWorkspaceId();
  const query = useConsoleQuery("partner.breakdown", { programId }, projectId, { expectedUserId: userId });
  if (!query.data || query.error) return <ReadState query={query} />;
  const { events, rewards, recentEvents } = query.data;
  const params = { workspaceId, projectId };
  return <section className="space-y-3 border-t pt-4 tabular-nums">
    <h2 className="text-base font-semibold">{tr("За всё время", "All-time activity")}</h2>
    <div className="grid gap-4 sm:grid-cols-2">
      <div>
        <Link className={linkStyle} to="/$workspaceId/$projectId/developers" params={params}
          search={{ tab: "events", directory: "partner", filters: { programId } }}>{tr("События", "Events")}</Link>
        <ul className="divide-y">{events.map(row => <li className="py-2" key={`${row.definitionId}:${row.status}`}>
          <Link className={linkStyle} to="/$workspaceId/$projectId/developers" params={params}
            search={{ tab: "events", directory: "partner", filters: { programId, definitionId: row.definitionId, status: row.status } }}>
            {row.eventName} · {row.status} · {row.count}</Link>
        </li>)}</ul>
      </div>
      <div>
        <Link className={linkStyle} to="/$workspaceId/$projectId/rewards" params={params} search={{ directory: "partner", filters: { programId } }}>{tr("Награды", "Rewards")}</Link>
        <ul className="divide-y">{rewards.map(({ status, rewardType, currency, count, amountMinor }) =>
          <li className="py-2" key={JSON.stringify([rewardType, status, currency])}>
            <Link className={linkStyle} to="/$workspaceId/$projectId/rewards" params={params}
              search={{ directory: "partner", filters: { programId, rewardType, status, ...(currency ? { currency, group: "exact" } : { group: "noCurrency" }) } }}>
              {rewardType} · {status} · {count} · {partnerMoney(amountMinor, currency)}</Link>
          </li>)}</ul>
      </div>
    </div>
    {recentEvents.length > 0 && <><h3 className="font-medium">{tr("Последние события", "Recent events")}</h3>
      <ul className="divide-y">{recentEvents.map(row => <li key={row.id} className="flex flex-wrap justify-between gap-2 py-2">
        <Link className={linkStyle} to="/$workspaceId/$projectId/developers" params={params}
          search={{ tab: "events", directory: "partner", detail: row.id, filters: { programId } }}>{row.eventName} · {row.status}</Link>
        {formatPartnerDate(row.createdAt)}
      </li>)}</ul></>}
  </section>;
}
