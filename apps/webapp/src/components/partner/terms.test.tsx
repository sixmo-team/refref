// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PartnerTerms } from "./terms";

it("describes the reviewed access period and no-commission policy before consent", () => {
  const html = renderToStaticMarkup(
    <PartnerTerms body="" startDate={null} endDate={null} effectiveRules={[]} economics={{
      validFrom: null, validUntil: null, eligiblePlans: ["annual"], combine: "exclude", minMinor: null,
      usage: "oncePerTenantCode", buyerOffer: false, firstPaidOnly: false, commission: null,
      accessGrant: { closedPlanRef: "private", benefitTerm: "P3M" },
    }} />,
  );
  const text = new DOMParser().parseFromString(html, "text/html").body.textContent;
  expect(text).toContain("annual");
  expect(text).toContain("private");
  expect(text).toMatch(/3 (months|мес)/);
  expect(text).toMatch(/no cash commission|комиссия не предусмотрена/);
  expect(text).not.toMatch(/All qualifying paid purchases|Учитываются все подходящие/);
});

it("keeps publisher markup inert and shows every distinct rate without counting the same commission twice", () => {
  const body = 'Use the code.\n<img src="/not-a-tracker">';
  const config = {
    schemaVersion: 1, participantType: "referrer", trigger: { event: "purchase" },
    reward: { type: "cash", unit: "percent", amount: 0.123456, currency: "RUB" },
  } as const;
  const html = renderToStaticMarkup(
    <PartnerTerms body={body} startDate={null} endDate={null}
      economics={{ currency: "RUB", validityDays: 17, commission: { basis: "payable_amount", rules: [
        { ruleId: "same", config, priority: 1 },
        { ruleId: "frozen", config: { ...config, reward: { ...config.reward, amount: 12 } }, priority: 2 },
      ] }, buyerDiscount: { kind: "percent", percentDecimal: "7.25", minPurchaseAmountMinor: 12005 } }}
      effectiveRules={[
        { id: "extra", config: { amountMinor: 308 }, type: "cash", priority: 0 },
        { id: "same", config, type: "cash", priority: 1 },
      ]} />,
  );
  const page = new DOMParser().parseFromString(html, "text/html");
  expect(page.querySelector("img")).toBeNull();
  expect(page.querySelector("article")?.textContent).toBe(body);
  const text = page.body.textContent;
  expect(text.match(/0[.,]123456%/g)).toHaveLength(1);
  expect(text).toMatch(/7[.,]25%/);
  expect(text).toMatch(/120[.,]05/);
  expect(text).toMatch(/17 days from program start|17 дн.*от начала программы/);
  expect(text).toMatch(/3[.,]08.*0[.,]123456%.*12%/);
});

it("keeps discount restrictions off the fixed commission in the consent text", () => {
  const html = renderToStaticMarkup(
    <PartnerTerms body="" startDate={null} endDate={null} effectiveRules={[]} economics={{
      currency: "RUB", firstPaidOnly: true, validityDays: 73,
      buyerDiscount: { kind: "percent", percentDecimal: "10", minPurchaseAmountMinor: 61700 },
      commission: { basis: "payable_amount", rules: [{ ruleId: "cash", priority: 0, config: {
        schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer", conditions: { firstPaidOnly: true },
        reward: { type: "cash", amount: 0.25, currency: "RUB", unit: "fixed", minPurchaseAmount: 98765, validityDays: 421 },
      } }] },
    }} />,
  );
  const page = new DOMParser().parseFromString(html, "text/html");
  expect(page.querySelector("li")?.textContent).toMatch(/0[.,]25/);
  expect(page.body.textContent).toContain("RUB");
  expect(page.body.textContent).not.toMatch(/98\D?765|421/);
  expect(page.body.textContent).toMatch(/10%.*617.*73/);
});
