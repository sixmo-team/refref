import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { consoleContracts, type ConsoleRequest, type PartnerRewardConfig } from "@refref/api-contracts/apps/v1";
import { frozenCommissionRuleConfigSchema } from "@refref/api-contracts/v1";
import { partnerSchema as p } from "@refref/coredb";
import { and, eq, inArray, sql } from "drizzle-orm";
import { lockLinkProject } from "../link-destinations.js";
import { serverNow } from "../programs.js";
import { fail, type Transaction } from "../service.js";
import { admin, member, project, readProgram, scope } from "./admission.js";
import { programDesign } from "./design.js";
import { programHistory } from "./program-history.js";
import { verifiedLandingPage } from "./landing.js";
import { partnerEffectiveRules, partnerTermsFingerprint } from "./membership.js";
import { freezeEconomics, periodOf, reviewOf, rulesEditable, settingsOf, type EconomicsDraft } from "./program-policy.js";
import { templateChanges } from "./programs.js";

const programs = p.program;
const rules = p.rule;
const result = { programId: programs.id, version: programs.version, revision: programs.revision, status: programs.status };
type Program = typeof programs.$inferSelect;
type Change = { projectId: string; programId: string; revision: number };
const stamp = (program: Program) => ({ programId: program.id, version: program.version, revision: program.revision, status: program.status });

async function lock(tx: Transaction, { projectId, programId, revision }: Change) {
  const program = await readProgram(tx, projectId, programId, "update");
  if (program.revision !== revision || program.status === "archived" || program.status === "ended")
    fail("conflict", "Program changed or is no longer editable.");
  return program;
}
function allRules(tx: Transaction, { projectId, programId }: Pick<Change, "projectId" | "programId">) {
  return tx.select().from(rules).where(and(eq(rules.projectId, projectId), eq(rules.programId, programId)))
    .orderBy(sql`${rules.id} COLLATE "C"`).for("share");
}

export const createPartnerProgram = member(consoleContracts["partner.create"].request.extend(project),
  async (tx, { projectId, name, templateId }) => {
    await lockLinkProject(tx, projectId, "no key update");
    const [policy] = await tx.select({ projectId: p.projectPolicy.projectId }).from(p.projectPolicy)
      .where(eq(p.projectPolicy.projectId, projectId));
    if (!policy) fail("conflict", "This project has no partner policy.");
    const [created] = await tx.insert(programs).values({ id: randomUUID(), projectId, name, templateId,
      mode: "classic", status: "pending_setup", config: { schemaVersion: 1 } })
      .onConflictDoNothing({ target: [programs.projectId, programs.templateId] }).returning(result);
    if (!created) fail("conflict", "This template is already in use, including archived programs.");
    return created;
  });

// B stored Single's signup form in the same field as Double's checkout price.
// Keep its actual rule (including retired rows), not a second checkout benefit.
function editableReview(row: Program, all: (typeof rules.$inferSelect)[]) {
  const review = reviewOf(row, all);
  // B saved the template row but not the form. Use only its proven, effective
  // unit (including legacy percentage → fixed), never a custom or retired rate.
  if (row.mode === "classic" && settingsOf(row.config).rewardConfig == null) {
    const templates = all.filter(r => r.isActive && r.origin === "template" && r.type === "referrer_purchase_reward");
    const config = templates.length === 1 && frozenCommissionRuleConfigSchema.safeParse(templates[0]!.config).data;
    if (config && config.reward.amount > 0 && !config.conditions?.firstPaidOnly &&
      config.reward.minPurchaseAmount === undefined && config.reward.validityDays === undefined) {
      const { amount, unit, currency } = config.reward;
      review.currency = currency;
      review.rewardConfig = { referrer: { type: "cash", value: amount, valueType: unit === "percent" ? "percentage" : "fixed", currency } };
    }
  }
  if (row.templateId !== "double-sided" && review.rewardConfig) delete review.rewardConfig.referee;
  return review;
}

export const getPartnerProgram = member(consoleContracts["partner.get"].request.extend(project), async (tx, input) => {
  const row = await readProgram(tx, input.projectId, input.programId, "share");
  const config = settingsOf(row.config);
  const all = await allRules(tx, input);
  const shape = consoleContracts["partner.get"].response;
  const design = await programDesign(tx, input.projectId, config);
  const legacy = config.notification !== undefined || config.actions !== undefined ? programHistory(config) : null;
  const brand = shape.shape.brandConfig.safeParse(config.brandConfig).data;
  return shape.parse({ ...stamp(row), templateId: row.templateId, name: row.name, mode: row.mode,
    serverTracking: row.serverTracking, rulesEditable: rulesEditable(row), ...editableReview(row, all), rules: all,
    ...(legacy && { history: { installationComplete: legacy.installationComplete,
      referralReward: legacy.reward && { amount: legacy.reward.amount, currency: legacy.reward.currency } } }),
    brandConfig: brand && verifiedLandingPage(brand.landingPageUrl, [brand.landingPageUrl]) ? brand : null,
    widgetConfig: design ? { ...design, referralLink: "" } : null });
});

export const updatePartnerProgram = member(consoleContracts["partner.update"].request.extend(project), async (tx, input) => {
  const { projectId, programId, name, brandConfig, widgetConfig } = input;
  if (!name && !brandConfig && !Object.keys(widgetConfig ?? {}).length) fail("invalid", "No presentation change.");
  if (brandConfig) {
    const website = await lockLinkProject(tx, projectId);
    const [policy] = await tx.select({ origins: p.projectPolicy.landingOrigins }).from(p.projectPolicy)
      .where(eq(p.projectPolicy.projectId, projectId));
    const origins = policy?.origins ?? [];
    if (!verifiedLandingPage(brandConfig.landingPageUrl, website ? [website, ...origins] : origins))
      fail("invalid", "Use a trusted project landing page.");
  }
  const row = await lock(tx, input);
  const config = settingsOf(row.config);
  const design = widgetConfig && await programDesign(tx, projectId, config, config.widgetConfig == null);
  if (widgetConfig && !design) fail("conflict", "Reconcile the imported widget settings.");
  const [changed] = await tx.update(programs).set({ name, revision: row.revision + 1, updatedAt: sql`clock_timestamp()`,
    config: { ...config,
      ...(brandConfig && { brandConfig: { ...settingsOf(config.brandConfig), ...brandConfig } }),
      ...(widgetConfig && design && { widgetChannelOrder: Object.keys(widgetConfig.enabledPlatforms ?? design.enabledPlatforms), widgetConfig: {
        ...settingsOf(config.widgetConfig), ...design, ...widgetConfig, referralLink: "",
        ...(widgetConfig.cssVariables && { cssVariables: { ...settingsOf(design.cssVariables), ...widgetConfig.cssVariables } }),
      } }),
    },
  }).where(scope(projectId, programId)).returning(result);
  return changed!;
});

function dates(row: Program, input: { startDate?: string | null; endDate?: string | null }) {
  const date = (next: string | null | undefined, current: Date | null) => next === undefined ? current : next ? new Date(next) : null;
  const startDate = date(input.startDate, row.startDate);
  const endDate = date(input.endDate, row.endDate);
  if (startDate && endDate && startDate >= endDate) fail("invalid", "End must be after start.");
  return { startDate, endDate };
}

function proposed(row: Program, review: EconomicsDraft, input: ConsoleRequest<"partner.configure">) {
  const previous = review.rewardConfig;
  const config = settingsOf(row.config);
  if (row.status === "paused" || row.mode === "offer" || (!previous && config.rewardConfig != null))
    fail("conflict", "Imported settings need reconciliation.");
  const server = input.serverTracking === true;
  if (!server && (input.firstPaidOnly || previous?.firstPaidOnly || config.serverTracking ||
    row.status === "pending_approval" || row.serverTracking || row.mode !== "classic" ||
    row.templateId === "double-sided" || input.discount || input.basis)) fail("conflict", "Explicit server configuration required.");
  if (server && input.signupDiscount !== undefined) fail("invalid", "Signup coupons require a classic Single.");
  if (input.discount && row.templateId !== "double-sided") fail("invalid", "A buyer discount requires Double.");
  const firstPaidOnly = input.firstPaidOnly ?? previous?.firstPaidOnly ?? false;
  const cash = input.cash === undefined ? previous?.referrer : input.cash;
  const discount = input.discount === undefined ? previous?.referee : input.discount;
  const basis = input.basis === undefined ? review.basis : input.basis;
  const currency = input.currency ?? cash?.currency ?? discount?.currency ?? review.currency;
  if (server && (!currency || (cash && !basis) || (discount && discount.currency !== currency)))
    fail("invalid", "Specify currency and commission basis.");
  const rewardConfig: PartnerRewardConfig = {
    firstPaidOnly,
    ...(cash && { referrer: { type: "cash", valueType: cash.valueType, value: cash.value, currency: cash.currency, ...(basis && { basis }) } }),
    ...(discount && { referee: { ...discount, type: "discount" } }),
  };
  return { rewardConfig, firstPaidOnly, currency, basis };
}

export const savePartnerProgram = admin(consoleContracts["partner.configure"].request.extend(project), async (tx, input) => {
  const row = await lock(tx, input);
  const { projectId, programId, serverTracking } = input;
  const all = await allRules(tx, input);
  const draft = proposed(row, editableReview(row, all), input);
  const period = dates(row, input);
  const confirmations = [...(input.stackIds ?? []), ...(input.excludedIds ?? [])];
  if (confirmations.length) {
    const owned = new Set(all.map(rule => rule.id));
    if (confirmations.some(id => !owned.has(id))) fail("not_found", "Rule not found.");
  }
  const legacy = consoleContracts["partner.ruleCreate"].request.shape.config;
  if (all.some(rule => rule.isActive && !legacy.safeParse(rule.config).success))
    fail("conflict", "Reconcile invalid historical rules before changing program terms.");
  let diff: ReturnType<typeof templateChanges>;
  try {
    // Changing the policy can replace a live template, but never recreate a
    // template which the merchant converted to a custom rule or retired.
    const updateTemplate = input.cash === undefined && input.firstPaidOnly !== undefined &&
      all.some(rule => rule.isActive && rule.origin === "template" && rule.type === "referrer_purchase_reward");
    const cash = updateTemplate ? draft.rewardConfig.referrer : input.cash;
    diff = templateChanges(row, all, { ...input, cash, currency: draft.currency ?? undefined, firstPaidOnly: draft.firstPaidOnly });
  } catch (error) {
    if (error instanceof RangeError) fail("invalid", "Invalid reward precision.");
    if (error instanceof Error && error.constructor === Error) fail("conflict", error.message);
    throw error;
  }
  const additions = diff.create.map(r => ({ ...r, id: randomUUID(), projectId, programId }));
  const retire = new Set(diff.retire);
  const active = [...all.filter(r => r.isActive && !retire.has(r.id)), ...additions];
  if (serverTracking) freezeEconomics(draft, active);
  else if (!active.length) fail("invalid", "Choose an active reward or a buyer discount.");
  const config = settingsOf(row.config);
  const proposal = serverTracking ? { currency: draft.currency, basis: draft.basis } : undefined;
  if (!additions.length && !retire.size && isDeepStrictEqual(config.rewardConfig, draft.rewardConfig) &&
      isDeepStrictEqual(config.serverProposal, proposal) && isDeepStrictEqual(periodOf(row), periodOf(period)) &&
      row.status !== "pending_setup") return stamp(row);
  if (retire.size) await tx.update(rules).set({ isActive: false, updatedAt: sql`clock_timestamp()` }).where(and(
    eq(rules.projectId, projectId), eq(rules.programId, programId), inArray(rules.id, diff.retire)));
  if (additions.length) await tx.insert(rules).values(additions);
  // Only a new shell has no design. Later reward saves, including reviews
  // of imported programs, must never regenerate a merchant's copy or colors.
  if (row.status === "pending_setup" && config.widgetConfig == null) {
    const design = await programDesign(tx, projectId, { ...config, rewardConfig: draft.rewardConfig }, true);
    config.widgetConfig = design;
    config.widgetChannelOrder = Object.keys(design!.enabledPlatforms);
  }
  const [changed] = await tx.update(programs).set({
    revision: row.revision + 1, version: row.version + 1, updatedAt: sql`clock_timestamp()`,
    status: serverTracking ? "pending_approval" : row.status === "pending_setup" ? "active" : row.status,
    config: { ...config, rewardConfig: draft.rewardConfig, serverProposal: proposal, serverTracking: undefined },
    approvedBy: null, approvedAt: null, approvedEconomics: null,
    ...(input.startDate !== undefined && { startDate: period.startDate }),
    ...(input.endDate !== undefined && { endDate: period.endDate }),
  }).where(scope(projectId, programId)).returning(result);
  return changed!;
});

export const reviewEconomics = admin(consoleContracts["partner.approve"].request.extend(project), async (tx, input, actor) => {
  const row = await lock(tx, input);
  if (row.mode === "offer" || row.status !== "pending_approval" ||
    (row.templateId !== "single-sided" && row.templateId !== "double-sided"))
    fail("conflict", "A pending review of an available template is required.");
  const { projectId, programId } = input;
  const draft = reviewOf(row, await allRules(tx, input));
  // A pre-existing pending proposal must be corrected and reviewed anew.
  if (row.templateId !== "double-sided" && draft.rewardConfig?.referee)
    fail("conflict", "Reconfigure this program without a buyer discount before approval.");
  if (row.version !== input.version || draft.reviewFingerprint !== input.reviewFingerprint ||
      draft.termsFingerprint !== input.termsFingerprint || draft.currency !== input.currency || draft.basis !== input.basis ||
      !isDeepStrictEqual(input.reviewedPeriod, draft.period)) fail("conflict", "Reload and review the current terms.");
  const period = dates(row, input);
  const active = await partnerEffectiveRules(tx, projectId, programId);
  const economics = freezeEconomics(draft, active);
  if (economics.validityDays !== null && !period.startDate) fail("invalid", "A time-limited discount needs a start date.");
  const approvedAt = await serverNow(tx);
  const [saved] = await tx.update(programs).set({ revision: row.revision + 1, updatedAt: approvedAt,
    status: "active", mode: "frozen", serverTracking: true, approvedEconomics: economics, approvedBy: actor.id, approvedAt,
    ...(input.startDate !== undefined && { startDate: period.startDate }),
    ...(input.endDate !== undefined && { endDate: period.endDate }),
    config: { ...settingsOf(row.config), serverTracking: { termsFingerprint: draft.termsFingerprint,
      approvedBy: actor.id, approvedAt: approvedAt.toISOString(), calculationVersion: 1, ownershipVerified: true } },
  }).where(scope(projectId, programId)).returning();
  if (!saved) throw new Error("Locked partner program disappeared");
  const selected = scope(projectId, programId);
  await tx.insert(p.programReview).values({ projectId, programId, version: saved.version, approvedBy: actor.id, approvedAt,
    startDate: sql`(select ${programs.startDate} from ${programs} where ${selected})`,
    endDate: sql`(select ${programs.endDate} from ${programs} where ${selected})`,
    digest: partnerTermsFingerprint(saved, active), economics, rewardConfig: draft.rewardConfig, effectiveRules: active,
    confirmation: input,
  });
  return stamp(saved);
});

export const archivePartnerProgram = admin(consoleContracts["partner.archive"].request.extend(project), async (tx, input) => {
  await lockLinkProject(tx, input.projectId, "no key update");
  const row = await lock(tx, input);
  if (row.status === "pending_setup") {
    // Existing rules, links or obligations are always retained, even if inactive.
    const [used] = await tx.execute<{ referenced: boolean }>(sql`SELECT ${sql.join(
      [p.rule, p.programReview, p.terms, p.code, p.referral, p.event, p.purchase, p.commission].map(table =>
        sql`EXISTS (SELECT FROM ${table} WHERE ${table.projectId}=${row.projectId} AND ${table.programId}=${row.id})`), sql` OR `,
    )} AS referenced`);
    if (used && !used.referenced) {
      await tx.delete(programs).where(scope(row.projectId, row.id));
      return { ...stamp(row), status: "deleted" };
    }
  }
  const [archived] = await tx.update(programs).set({ status: "archived", selfService: false,
    config: sql`jsonb_set(coalesce(${programs.config}, '{}'::jsonb), '{selfService}',
      coalesce(nullif(${programs.config}->'selfService','null'::jsonb),'{}'::jsonb) || '{"enabled":false}'::jsonb)`,
    revision: row.revision + 1, updatedAt: sql`clock_timestamp()` }).where(scope(row.projectId, row.id)).returning(result);
  return archived!;
});
