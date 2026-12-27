import type { PortalResponse } from "@refref/api-contracts/apps/v1";
import { majorToMinor } from "@refref/types";
import { formatPartnerAmount, formatPartnerDate, tr } from "../../lib/partner-language";

type Rules = PortalResponse<"rules">;
type TermsProps = Pick<Rules, "body" | "startDate" | "endDate" | "effectiveRules"> & {
  economics: Rules["economics"] | null;
};

function minorAmount(value: number, currency?: string) {
  return currency && /^[A-Z]{3}$/.test(currency)
    ? formatPartnerAmount(BigInt(value), currency)
    : `${value} ${tr("в минимальных единицах валюты", "minor currency units")}`;
}

function decimal(value: number) {
  return value.toLocaleString(tr("ru-RU", "en-US"), { maximumSignificantDigits: 21 });
}

// A reward's amount and minimum are in major units; the buyer discount and
// older amountMinor projections are already in minor units.
function majorAmount(value: number, currency?: string) {
  const minor = majorToMinor(String(value), 2);
  return minor && currency && /^[A-Z]{3}$/.test(currency)
    ? formatPartnerAmount(BigInt(minor), currency)
    : `${decimal(value)} ${currency ?? ""}`;
}

function Rate({ config, type, currency }: {
  config: Rules["effectiveRules"][number]["config"];
  type: string;
  currency?: string;
}) {
  const { reward, participantType, conditions, trigger } = config;
  const unit = reward?.currency ?? currency;
  const kind = reward?.type ?? type;
  const event = trigger?.event;
  return (
    <li>
      {kind === "cash" ? tr("Вознаграждение", "Commission") : kind === "discount" ? tr("Скидка", "Discount") : kind}
      {participantType === "referrer" && tr(" партнёру", " for the partner")}
      {participantType === "referee" && tr(" покупателю", " for the buyer")}
      {event && ` (${event === "purchase" ? tr("покупка", "purchase") : event === "signup" ? tr("регистрация", "sign-up") : event})`}
      {reward && <>: <strong>{reward.unit === "percent" ? `${decimal(reward.amount)}%` : majorAmount(reward.amount, unit)}</strong></>}
      {!reward && config.amountMinor !== undefined && <>: <strong>{minorAmount(config.amountMinor, unit)}</strong></>}
      {kind === "discount" && reward?.minPurchaseAmount !== undefined && `; ${tr("покупка от", "minimum purchase")} ${majorAmount(reward.minPurchaseAmount, unit)}`}
      {kind === "discount" && reward?.validityDays !== undefined && `; ${tr("срок действия (дни)", "validity in days")}: ${reward.validityDays}`}
      {conditions?.firstPaidOnly && tr("; только первая оплата", "; first payment only")}
    </li>
  );
}

function benefitDuration(term: string) {
  const count = Number(term.slice(1, -1));
  const unit = term.endsWith("D") ? "day" : term.endsWith("M") ? "month" : "year";
  return new Intl.NumberFormat(tr("ru-RU", "en-US"), { style: "unit", unit, unitDisplay: "long" }).format(count);
}

export function PartnerTerms({ body, startDate, endDate, economics, effectiveRules }: TermsProps) {
  const offer = economics?.usage ? economics : null;
  const legacy = economics?.usage ? null : economics;
  const { commission, firstPaidOnly } = economics ?? {};
  const currency = offer ? "RUB" : legacy?.currency;
  const discount = legacy?.buyerDiscount;
  const basis = commission?.basis ?? legacy?.basis;
  const heading = tr("Условия программы", "Program terms");
  // Preserve the server's review order, then show any frozen-only commissions.
  const effectiveIds = commission?.rules.length ? new Set(effectiveRules.map(rule => rule.id)) : null;
  return (
    <section aria-label={heading} className="min-w-0 space-y-4 text-sm leading-relaxed [overflow-wrap:anywhere]">
      <div className="space-y-2 rounded-xl border bg-muted/30 p-4">
        <h2 className="text-base font-semibold">{heading}</h2>
        <p>{tr("Период программы", "Program period")}: {startDate ? formatPartnerDate(startDate) : tr("без даты начала", "no start date")} – {endDate ? formatPartnerDate(endDate) : tr("без даты окончания", "no end date")}</p>
        {!economics && <p>{tr("Финансовые условия ещё не утверждены.", "The financial terms have not been approved yet.")}</p>}
        {currency && <p>{tr("Валюта", "Currency")}: {currency}</p>}
        {offer && <>
          {offer.accessGrant && <p>{tr("Доступ к закрытому тарифу", "Closed plan access")}: <strong>{offer.accessGrant.closedPlanRef}</strong>
            {" — "}{benefitDuration(offer.accessGrant.benefitTerm)}</p>}
          {offer.buyerOffer && <p>{tr("Для покупателя предусмотрено специальное предложение.", "A special offer applies to the buyer.")}</p>}
          {offer.validFrom && <p>{tr("Предложение действует с", "Offer valid from")} {formatPartnerDate(new Date(offer.validFrom))}</p>}
          {offer.validUntil && <p>{tr("Действует до (не включительно)", "Offer ends before")} {formatPartnerDate(new Date(offer.validUntil))}</p>}
          <p>{tr("Подходящие тарифы", "Eligible plans")}: {offer.eligiblePlans?.join(", ") ?? tr("все", "all")}</p>
          {offer.minMinor !== null && <p>{tr("Минимальная покупка", "Minimum purchase")}: {formatPartnerAmount(BigInt(offer.minMinor), "RUB")}</p>}
          <p>{tr("Совмещение с другими предложениями", "Combining with other offers")}: {offer.combine === "allow"
            ? tr("разрешено", "allowed") : offer.combine === "exclude" ? tr("запрещено", "not allowed") : tr("не определено", "unknown")}</p>
          <p>{tr("Для одного клиента каждый код можно применить только один раз.", "Each customer can use each code only once.")}</p>
          {offer.firstPaidOnly && <p>{tr("Только для клиентов без предыдущих оплат.", "Only customers with no previous payments qualify.")}</p>}
        </>}
        {!offer && firstPaidOnly !== undefined && <p>{firstPaidOnly
          ? tr("Учитывается только первая подходящая подтверждённая оплата плательщика.", "Only the payer’s first qualifying payment counts.")
          : tr("Учитываются все подходящие подтверждённые покупки.", "All qualifying paid purchases count.")}</p>}
        {basis && <p>{tr("База расчёта", "Commission basis")}: {basis === "base_amount"
          ? tr("стоимость покупки до скидки", "purchase price before discount")
          : basis === "payable_amount" ? tr("уплаченная сумма после скидки", "amount paid after discount") : basis}</p>}
        {discount && <p>{tr("Скидка покупателю", "Buyer discount")}: {discount.kind === "none" ? tr("нет", "none") : <>
          {discount.kind === "percent" ? `${decimal(Number(discount.percentDecimal))}%` : minorAmount(discount.amountMinor, currency)}
          {discount.minPurchaseAmountMinor !== null && `; ${tr("покупка от", "minimum purchase")} ${minorAmount(discount.minPurchaseAmountMinor, currency)}`}
          {legacy?.validityDays != null && `; ${legacy.validityDays} ${tr("дн. от начала программы", legacy.validityDays === 1 ? "day from program start" : "days from program start")}`}
        </>}</p>}
        {(commission === null || commission?.rules.length === 0) && <p>{tr("Денежная комиссия не предусмотрена.", "There is no cash commission.")}</p>}
        {commission && commission.rules.length > 1 && <p>{tr("Подходящие комиссии суммируются.", "All qualifying commissions are added together.")}</p>}
        {(effectiveRules.length > 0 || effectiveIds) && (
          <ul className="list-disc space-y-1 pl-5">
            {effectiveRules.map(rule => <Rate key={rule.id} config={rule.config} type={rule.type} currency={currency} />)}
            {commission?.rules.map(rule => !effectiveIds?.has(rule.ruleId) && <Rate key={rule.ruleId} config={rule.config} type="cash" currency={currency} />)}
          </ul>
        )}
      </div>
      {body && <article className="max-w-prose whitespace-pre-wrap">{body}</article>}
    </section>
  );
}
