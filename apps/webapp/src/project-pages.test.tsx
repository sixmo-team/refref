// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
// jsdom has no Web Animations API, and Base UI reads the running animations.
Reflect.set(Element.prototype, "getAnimations", () => []);

// A build with its own API origin: the install snippets must show it.
vi.hoisted(() => vi.stubEnv("VITE_API_URL", "https://api.example.test"));

// The Better Auth client of core: one signed-in user, whose last-used
// Workspace is Alpha, and who is also a member of Bravo.
const member = vi.hoisted(() => ({ role: "owner", tailRole: "member", denyContinuation: false }));
const authClient = vi.hoisted(() => {
  const organizations = [
    {
      id: "ws_a",
      name: "Alpha",
      slug: "alpha",
      logo: null,
      createdAt: 0,
    },
    {
      id: "ws_b",
      name: "Bravo",
      slug: "bravo",
      logo: null,
      createdAt: 0,
    },
  ];
  const session = {
    user: {
      id: "user-a",
      name: "Ada",
      email: "ada@example.test",
      emailVerified: true,
      image: null,
      lastActiveOrganizationId: "ws_a",
    },
    session: { activeOrganizationId: "ws_a" },
  };
  const sessionState = {
    data: session,
    error: null,
    isPending: false,
    isRefetching: false,
  };
  /**
   * A Better Auth client call: the data with `fetchOptions.throw`, else
   * `{ data, error }`.
   */
  const answer =
    <T, A extends object>(data: (input: Partial<A>) => T) =>
    (input: Partial<A> & { fetchOptions?: { throw?: boolean } } = {}) =>
      Promise.resolve(
        input.fetchOptions?.throw
          ? data(input)
          : { data: data(input), error: null },
      );
  return {
    getSession: answer(() => session),
    organization: {
      list: () => Promise.resolve({ data: organizations, error: null }),
      setActive: vi.fn<
        (input: {
          organizationId: string;
        }) => Promise<{ data: null; error: null }>
      >(() => Promise.resolve({ data: null, error: null })),
      getActiveMemberRole: () => Promise.resolve({ role: member.role }),
      // The Better Auth routes that the Better Auth UI Workspace cards call.
      getFullOrganization: answer(
        ({ query }: { query?: { organizationSlug?: string } }) => ({
          ...(organizations.find(
            (organization) => organization.slug === query?.organizationSlug,
          ) ?? organizations[0]),
          members: [],
          invitations: [],
        }),
      ),
      listMembers: vi.fn(
        answer(({ query }: { query?: {
          organizationId?: string; limit?: number; offset?: number; filterValue?: string;
        } }) => {
          const { organizationId = "ws_a", limit = 100, offset = 0, filterValue } = query ?? {};
          if (offset > 0 && member.denyContinuation)
            throw Object.assign(new Error("Forbidden"), { status: 403, error: { message: "Team access lost." } });
          const rows = [{
            id: "member-a", organizationId, userId: "user-a", role: member.role,
            createdAt: new Date("2026-09-01T00:00:00.000Z"), user: session.user,
          }];
          if (organizationId === "ws_b") {
            for (let i = 1; i <= 100; i++) rows.push({
              id: `member-b${String(i).padStart(3, "0")}`, organizationId, userId: `user-b${i}`,
              role: i === 1 && member.role !== "owner" ? "owner" : i === 100 ? member.tailRole : "member",
              createdAt: new Date("2026-09-02T00:00:00.000Z"),
              user: { ...session.user, id: `user-b${i}`, name: i === 100 ? "Lin Chen" : `Bravo ${i}`, email: `b${i}@example.test` },
            });
          }
          const matches = rows.filter(row => !filterValue || row.role === filterValue);
          return { members: matches.slice(offset, offset + limit), total: matches.length };
        }),
      ),
      listInvitations: answer(() => []),
      hasPermission: answer(() => ({ success: member.role !== "member", error: null })),
    },
    useSession: () => sessionState,
    useListOrganizations: () => ({ data: organizations, isPending: false }),
    $fetch: vi.fn((_path: string, { query }: { query: { before?: string } }): Promise<unknown> =>
      Promise.resolve({
        items: Array.from({ length: query.before ? 1 : 50 }, (_, index) => ({
          id: query.before ? "key-b" : `key-a-${index}`,
          name: query.before ? "Older service" : index ? `Live backend ${index + 1}` : "Production backend",
          configId: query.before ? "sandbox" : "live",
          start: query.before ? "rr_sandbox_ab" : "rr_live_ab",
          expiresAt: null,
          createdAt: "2026-09-01T00:00:00.000Z",
          lastRequest: null,
          permissions: { projects: ["*"] },
        })),
        nextCursor: query.before ? undefined : "older",
      }),
    ),
    apiKey: { delete: vi.fn().mockResolvedValue({}) },
  };
});
const listWorkspaceInvitations = vi.hoisted(() => vi.fn<() => Promise<unknown[]>>(async () => []));
vi.mock("./lib/auth-client", () => ({ authClient, listWorkspaceInvitations }));

import { defaultWidgetConfig, programTemplates } from "@refref/types";
import { consoleQuery } from "./lib/console";
import * as csv from "./lib/csv";
import { queryClient } from "./lib/query-client";
import { config } from "./lib/config";
import { App, createAppRouter } from "./router";

const at = "2026-09-28T10:11:12.345Z";
/** The `/apps/v1` path of the Acme Project of Workspace Alpha. */
const acmePath = "/apps/v1/workspaces/ws_a/projects/prj_acme";
const record = (id: string) => ({
  id,
  projectId: "prj_acme",
  createdAt: at,
  updatedAt: at,
});
const project = {
  ...record("prj_acme"),
  workspaceId: "ws_a",
  environment: "live",
  liveProjectId: null,
  name: "Acme",
  slug: "acme",
  logo: null,
  logoDark: null,
  icon: null,
  brandColor: null,
  url: "https://acme.example.test",
  playPackageName: null,
  appStoreId: null,
  androidRedirect: false,
  iosInterstitial: false,
  metadata: null,
  qualifyingEventTypes: ["signup", "purchase"],
};
const widgetConfig = {
  ...defaultWidgetConfig,
  title: "Stored title",
  subtitle: "Stored subtitle",
  shareMessage: "Join me",
};
const program = {
  ...record("program-a"),
  kind: "referral",
  name: "Spring referrals",
  status: "active",
  startDate: null,
  endDate: null,
  config: {
    schemaVersion: 1,
    brandConfig: {
      landingPageUrl: "https://acme.example.test/signup",
    },
    widgetConfig,
  },
};
const rule = {
  ...record("rule-a"),
  programId: "program-a",
  eventType: "purchase",
  beneficiaryRole: "referrer",
  purpose: "primary",
  name: "Launch reward",
  initialEffectiveAt: at,
};
const terms = {
  ...record("terms-a"),
  ruleId: "rule-a",
  programId: "program-a",
  beneficiaryRole: "referrer",
  benefitKind: "cash",
  version: 1,
  publishedAt: at,
  effectiveAt: at,
  enabled: true,
  calculation: "fixed",
  fixedAmountMinor: "2500",
  currency: "USD",
  currencyExponent: 2,
  rateBps: null,
  durationMode: "once",
  durationMonths: null,
  customUnitId: null,
  unit: null,
  quantity: null,
  validityDays: null,
  maxRewardsPerBeneficiary: null,
  roundingPolicy: "half_up",
  refundPolicy: "proportional",
  author: "user:user-a",
  changeNote: "First terms",
};
const published = {
  ruleId: "rule-a",
  termsVersionId: "terms-b",
  version: 2,
  publishedAt: at,
  effectiveAt: at,
};
// Grace refers; the Acme group is her referee, and Hedy acts for it.
const participant = (id: string, kind: string, externalId: string | null) => ({
  ...record(id),
  kind,
  externalId,
  name: null as string | null,
  email: null,
});
const referrer = {
  ...participant("participant-a", "individual", "ext-grace"),
  name: "Grace",
};
const referee = participant("participant-b", "group", "ext-acme");
const listed = (index: number) => ({
  ...participant(
    `participant-${index}`,
    "individual",
    `ext-participant-${index}`,
  ),
  isReferrer: false,
  isReferee: index % 2 === 1,
});
const enrollment = {
  ...record("enrollment-a"),
  participantId: "participant-a",
  programId: "program-a",
  startsAt: at,
  endsAt: null as string | null,
};
const enrollmentResult = {
  enrollmentId: "enrollment-a",
  participantId: "participant-a",
  programId: "program-a",
  startsAt: at,
  endsAt: at,
};
const code = {
  ...record("code-a"),
  code: "GRACE1",
  participantId: "participant-a",
  programId: "program-a",
};
const link = { ...record("link-a"), slug: "grace", refCodeId: "code-a" };
const referral = {
  ...record("referral-a"),
  referrerParticipantId: "participant-a",
  refereeParticipantId: "participant-b",
  enrollmentId: "enrollment-a",
  programId: "program-a",
  touchId: "touch-a",
  touchKind: "click",
  bindingEventId: "event-a",
  bindingSubscriptionFactId: null,
  bindingOccurredAt: at,
  selectedAt: at,
  policyVersionId: "policy-a",
  void: null,
};
const event = {
  ...record("event-a"),
  participantId: "participant-b",
  type: "purchase",
  actorParticipantId: "participant-c" as string | null,
  sourceEventId: "source-event-a",
  occurredAt: at,
  receivedAt: at,
  normalizedFacts: {},
  factsHash: "facts-a",
  processingState: "pending",
  processingReason: "reward_evaluation_pending",
  attemptCount: 1,
  nextAttemptAt: at,
};
const purchase = {
  ...record("purchase-a"),
  eventId: "event-a",
  eventType: "purchase",
  participantId: "participant-b",
  resourceType: "invoice",
  externalResourceId: "invoice-a",
  subscriptionId: null,
  paidAt: "2026-09-27T08:00:00.000Z",
  currency: "USD",
  currencyExponent: 2,
  paidAmountMinor: "10000",
  taxMinor: "0",
  commissionableAmountMinor: "10000",
};
const reward = {
  ...record("reward-a"),
  evaluationId: "evaluation-a",
  participantId: "participant-b",
  programId: "program-a",
  ruleId: "rule-a",
  termsVersionId: "terms-a",
  allowanceId: null,
  beneficiaryRole: "referrer",
  beneficiaryParticipantId: "participant-a",
  benefitKind: "cash",
  amountMinor: "2500",
  currency: "USD",
  currencyExponent: 2,
  typedBenefitSnapshot: null,
  purchaseId: "purchase-a",
  void: null as null | Record<string, string>,
  netAmountMinor: "2500",
  fulfillmentStatus: "pending",
  fulfillment: null,
  revocation: null,
  delivery: {
    method: "manual",
    status: "pending",
    reason: "awaiting_operator",
  },
};
const periodPath = "GET /apps/v1/workspaces/ws_a/projects/prj_acme/analytics/period";
const periodReport = () => {
  const empty = {
    signups: 0, known: 0, paid: 0, repeatBuyers: 0, rewarded: 0, purchases: 0,
    rewardCount: 0, revenue: [], rewards: [], referralRewards: [], adjustments: [], custom: [],
  };
  const totals = {
    ...empty, signups: 251, known: 250, paid: 101, purchases: 110, rewardCount: 260,
    revenue: [{ currency: "USD", exponent: 2, amount: "123456" }],
    rewards: [{ currency: "USD", exponent: 2, amount: "10000" }],
    referralRewards: [{ currency: "USD", exponent: 2, amount: "5000" }],
  };
  const series = [{ ...totals, index: 0 }];
  return {
    hasRewards: true, hasReferrals: true, activity: [],
    current: {
      ...totals, series,
      byProgram: [{ ...totals, id: "program-a", beneficiaries: 1, series, byRule: [] }],
      byReferrer: [{ ...totals, id: referrer.id, participant: referrer }],
    },
    previous: { ...empty, series: [], byProgram: [], byReferrer: [] },
  };
};
const rewardVoid = {
  id: "void-a",
  reasonCode: "fraud",
  reason: "Test purchase",
  actor: "user:user-a",
  voidedAt: at,
};
const evaluation = {
  ...record("evaluation-a"),
  eventId: "event-a",
  conversionAttributionId: "attribution-a",
  participantId: "participant-b",
  programId: "program-a",
  ruleId: "rule-a",
  termsVersionId: "terms-a",
  beneficiaryRole: "referrer",
  allowanceId: null,
  outcome: "earned",
  reason: "earned",
  calculationSnapshot: {},
  evaluatedAt: at,
};
const adjustment = {
  ...record("adjustment-a"),
  purchaseAdjustmentId: "purchase-adjustment-a",
  rewardId: "reward-a",
  purchaseId: "purchase-a",
  currency: "USD",
  signedAmountMinor: "-500",
  calculationSnapshot: {},
};
/**
 * Core: a handler for each `METHOD /apps/v1/...` route of the test. It returns
 * the body of a 200 response, or a `Response`.
 */
type Handler = (body: unknown, url: URL) => unknown;
let core: Record<string, Handler> = {};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const urlOf = (input: URL | RequestInfo) =>
  new URL(input instanceof Request ? input.url : input);
const fetch = vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
  const url = urlOf(input);
  const handler = core[`${init?.method ?? "GET"} ${url.pathname}`];
  const body: unknown =
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  if (!handler)
    return Promise.resolve(
      json(404, { error: { code: "NOT_FOUND", message: "Not found." } }),
    );
  // A handler can return a promise, to hold the response.
  return Promise.resolve(handler(body, url)).then((result) =>
    result instanceof Response ? result : json(200, result),
  );
});
/** The requests that core received for `METHOD /apps/v1/...`. */
const requests = (route: string) =>
  fetch.mock.calls.flatMap(([input, init]) => {
    const url = urlOf(input);
    return `${init?.method ?? "GET"} ${url.pathname}` === route
      ? [
          {
            query: Object.fromEntries(url.searchParams),
            body: (typeof init?.body === "string"
              ? JSON.parse(init.body)
              : undefined) as unknown,
          },
        ]
      : [];
  });

let root: Root | undefined;
let container: HTMLElement | undefined;

/** Opens `path` in the webapp, as a page load does. */
async function open(path: string) {
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [path] }),
  );
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root?.render(<App router={router} />));
  // Route loaders start lazy imports without awaiting them. Settle the chunks
  // before timing the workspace requests, including when a test runs alone.
  await act(() => vi.dynamicImportSettled());
  return router;
}

/** Retries `check` until it passes, as the page loads. */
async function waitFor(check: () => void) {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}

// Dialogs and toasts render outside the app container.
const text = () => document.body.textContent;
function find<Element extends HTMLElement>(
  selector: string,
  label?: string,
): Element {
  const found = [...document.body.querySelectorAll<Element>(selector)].find(
    (element) => label === undefined || element.textContent.trim() === label,
  );
  if (!found) throw new Error(`No ${selector} ${label ?? ""}`);
  return found;
}
const button = (label: string) => find<HTMLButtonElement>("button", label);
/** The first form field with `name`, in `form` when it is given. */
function field(name: string, form?: HTMLFormElement | null) {
  const found = (form ?? document.body).querySelector<
    HTMLInputElement | HTMLSelectElement
  >(`[name="${name}"]`);
  if (!found) throw new Error(`No field ${name}`);
  return found;
}

/** Enters a value, as React sees it for a controlled field. */
function enter(
  element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(element),
      "value",
    )?.set?.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? "change" : "input", {
        bubbles: true,
      }),
    );
  });
}
const click = (element: HTMLElement) => act(() => element.click());
/** The switch of the Widget badge. */
function badgeSwitch() {
  const found = find<HTMLLabelElement>(
    "label",
    "Show \u201cPowered by RefRef\u201d on the Widget",
  ).querySelector<HTMLElement>('[role="switch"]');
  if (!found) throw new Error("No badge switch");
  return found;
}
function submit(element: HTMLElement) {
  const form = element.closest("form");
  if (!form) throw new Error("No form");
  act(() => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  });
}

beforeAll(() => {
  // jsdom has no media queries or resize observer; the sidebar, the theme,
  // and the scroll area of the Widget preview use them.
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // The router scrolls to the top after each navigation, and the search
  // list scrolls to its selected item.
  window.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetch);
  queryClient.clear();
  member.role = "owner";
  member.tailRole = "member";
  member.denyContinuation = false;
  enrollment.endsAt = null;
  reward.void = null;
  reward.netAmountMinor = "2500";
  core = {
    ...Object.fromEntries(["ws_a", "ws_b"].map(id => [`GET /apps/v1/workspaces/${id}/team`, () => ({
      currentUserId: "user-a", currentUserRole: member.role,
      counts: { total: id === "ws_b" ? 101 : 1, owners: 1, admins: Number(id === "ws_b" && member.tailRole === "admin") },
      members: [{ memberId: "member-a", userId: "user-a", name: "Ada", email: "ada@example.test",
        avatar: null, role: member.role, joinedAt: at, isCurrentUser: true }],
    })])),
    "GET /apps/v1/workspaces/ws_a/projects": () => [
      { ...project, sandbox: { id: "prj_acme_sandbox", slug: "acme-sandbox" } },
    ],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme": () => ({
      ...project,
      counterpartId: "prj_acme_sandbox",
    }),
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/partner/programs": () => [],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/partner/catalog": () => [],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs": () => [
      { ...program, enrollmentCount: 3, referralCount: 2 },
    ],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a": () =>
      program,
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/benefit-rules":
      () => [rule],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules/rule-a/terms":
      () => [terms],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/referrers": () => [
      referrer,
    ],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants": () => [
      listed(1),
    ],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants/participant-a":
      () => ({
        participant: referrer,
        enrollments: [enrollment],
        refCodes: [code],
        links: [link],
        referredBy: null,
        referrals: [referral],
        events: [],
      }),
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants/participant-b":
      () => ({
        participant: referee,
        enrollments: [],
        refCodes: [],
        links: [],
        referredBy: referral,
        referrals: [],
        events: [event],
      }),
    [periodPath]: periodReport,
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/referrals": () => [
      {
        ...referral,
        facts: {
          referrer, referee, purchaseCount: 1, known: true,
          revenue: [{ currency: "USD", exponent: 2, amount: "10000" }],
          rewards: [{
            referrer: true, voided: reward.void !== null, count: 1, amount: reward.netAmountMinor,
            currency: "USD", exponent: 2, benefitKind: "cash", typedBenefitSnapshot: null,
          }],
        },
      },
    ],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/events": () => [event],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/purchases": () => [
      purchase,
    ],
    // Grace referred the Acme group, which paid $100.00.
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/purchase-totals": (
      _body,
      url,
    ) => {
      const usd = {
        currency: "USD",
        currencyExponent: 2,
        amountMinor: "10000",
      };
      const totals = {
        "participant-a": {
          purchaseCount: 0,
          known: true,
          paid: [],
          referralCount: 1,
          knownReferralCount: 1,
          paidReferralCount: 1,
          referredPurchaseCount: 1,
          referredPaid: [usd],
        },
        "participant-b": {
          purchaseCount: 1,
          known: true,
          paid: [usd],
          referralCount: 0,
          knownReferralCount: 0,
          paidReferralCount: 0,
          referredPurchaseCount: 0,
          referredPaid: [],
        },
      };
      return (url.searchParams.get("participantIds") ?? "")
        .split(",")
        .flatMap((id) =>
          id in totals
            ? [{ participantId: id, ...totals[id as keyof typeof totals] }]
            : [],
        );
    },
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/rewards": () => [reward],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/reward-evaluations": () => [
      evaluation,
    ],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/reward-adjustments": () => [
      adjustment,
    ],
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/summary":
      () => ({
        enrollments: 3,
        referrals: 2,
        earnedRewards: 1,
        customTotals: [],
      }),
    "GET /apps/v1/workspaces/ws_a/projects/prj_acme/custom-units": () => [],
    "POST /apps/v1/workspaces/ws_a/projects/prj_acme/partner/search": () => ({
      participants: [
        {
          id: "participant-a",
          kind: "individual",
          externalId: "ext-grace",
          name: "Grace",
          email: null,
        },
      ],
      programs: [{ source: "core", id: "program-a", name: "Spring referrals" }],
    }),
  };
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.unstubAllGlobals();
});

describe("Programs", () => {
  const admitted = () => ({ ...project, counterpartId: "prj_acme_sandbox", partnerPrograms: true });
  const catalog = `GET ${acmePath}/partner/catalog`;
  const campaign = {
    id: "program-a", name: "Merchant program", templateId: "single-sided", mode: "frozen", status: "active", referrals: 251,
  };

  it("list the Programs of the Project, and an owner can create one", async () => {
    await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Spring referrals"));
    expect(text()).toContain("3 enrolled");
    expect(text()).toContain("2 referrals in all");
    expect(
      find('a[href="/ws_a/prj_acme/programs/program-a"]').textContent,
    ).toContain("Spring referrals");
    expect(text()).toContain("New program");
    expect(text()).not.toContain("New partner program");
  });

  it("opens the selected program's Analytics, not the editor", async () => {
    const router = await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("View Analytics"));
    click(find("a", "View Analytics"));
    await waitFor(() => expect(router.state.location.pathname).toBe("/ws_a/prj_acme/analytics"));
    await waitFor(() => expect(requests(periodPath).at(-1)?.query.programId).toBe("program-a"));
    expect(router.state.location.search).toMatchObject({ program: "program-a" });
  });

  it("offers partner creation on an admitted empty Live project without hiding the native template gallery", async () => {
    core[`GET ${acmePath}`] = admitted;
    core[`GET ${acmePath}/programs`] = () => [];
    await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("New partner program"));
    expect(text()).toContain("New program");
  });

  it("Два program-a: links each program and its analytics through the right catalog", async () => {
    core[`GET ${acmePath}`] = admitted;
    core[catalog] = () => [campaign];
    await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Merchant program"));
    expect(text()).toContain("251 referrals");
    const link = find<HTMLAnchorElement>('a[href*="/analytics"][href*="program-a"]');
    expect(Object.fromEntries(new URL(link.href).searchParams)).toEqual({ source: "partner", partnerProgramId: "program-a" });
    expect(find('a[href="/ws_a/prj_acme/partners/program-a"]').textContent).toContain("Merchant program");
    expect(find('a[href="/ws_a/prj_acme/programs/program-a"]').textContent).toContain("Spring referrals");
  });

  it("memberCatalog: a member can open a partner-only project and create in its free slot without admin access", async () => {
    member.role = "member";
    core[`GET ${acmePath}`] = admitted;
    core[`GET ${acmePath}/programs`] = () => [];
    core[catalog] = () => [{ ...campaign, status: "archived" }];
    const post = `POST ${acmePath}/partner/programs`;
    const shell = { programId: "new-double", status: "pending_setup", version: 1, revision: 1 };
    core[post] = () => shell;
    const detail = `GET ${acmePath}/partner/programs/new-double`;
    core[detail] = () => ({
      ...shell, name: "Readers", mode: "classic", templateId: "double-sided", serverTracking: false, rulesEditable: true,
      currency: null, basis: null, period: { startDate: null, endDate: null }, termsFingerprint: "a".repeat(64),
      reviewFingerprint: "b".repeat(64), rules: [], rewardConfig: null, widgetConfig: null, brandConfig: null,
    });
    core[`${detail}/breakdown`] = () => ({ events: [], recentEvents: [], rewards: ["USD", "EUR"].map(currency =>
      ({ rewardType: "discount", status: "approved", count: 2, amountMinor: null, currency })) });
    const router = await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Merchant program"));
    expect(find('a[href="/ws_a/prj_acme/partners/program-a"]').textContent).toContain("archived");
    expect(text()).toContain("251 referrals");
    expect(text()).not.toMatch(/No programs yet|New program|Browse templates/);
    expect(requests(`GET ${acmePath}/partner/programs`)).toEqual([]);
    click(button("New partner program"));
    expect(field("templateId").value).toBe("double-sided");
    enter(field("name"), "Readers");
    submit(button("Create partner program"));
    await waitFor(() => expect(router.state.location.pathname).toBe("/ws_a/prj_acme/partners/new-double"));
    await waitFor(() => expect(button("Save brand")).toBeTruthy());
    for (const currency of ["USD", "EUR"]) {
      await waitFor(() => expect(find("a", `discount · approved · 2 · — ${currency}`).getAttribute("href")).toContain(currency));
    }
    expect(requests(post).map(r => r.body)).toEqual([{ name: "Readers", templateId: "double-sided" }]);
    expect(text()).not.toMatch(/Archive partner program|Save rewards|Approve saved terms|Add rule|Check access/);
    expect(requests(`${detail}/settings`)).toEqual([]);
    const rename = `PATCH ${acmePath}/partner/programs/new-double`;
    core[rename] = () => ({ ...shell, revision: 2 });
    const save = button("Save brand");
    enter(field("name", save.form), "Book club");
    expect(save.form?.checkValidity()).toBe(true);
    submit(save);
    await waitFor(() => expect(requests(rename).map(r => r.body)).toEqual([{ name: "Book club", revision: 1 }]));
  });

  it("memberCatalog: a failed catalog is not empty and retry recovers without replaying a creation conflict", async () => {
    member.role = "member";
    core[`GET ${acmePath}`] = admitted;
    core[`GET ${acmePath}/programs`] = () => [];
    core[catalog] = () => json(404, { error: { code: "NOT_FOUND", message: "Unavailable" } });
    await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Partner programs unavailable."));
    expect(text()).not.toMatch(/No programs yet|New partner program/);
    core[catalog] = () => [];
    click(button("Retry"));
    await waitFor(() => expect(text()).toContain("No programs yet"));
    click(button("New partner program"));
    enter(field("name"), "Already taken");
    const post = `POST ${acmePath}/partner/programs`;
    core[post] = () => {
      core[catalog] = () => [campaign];
      return json(409, { error: { code: "CONFLICT", message: "Slot in use" } });
    };
    submit(button("Create partner program"));
    await waitFor(() => expect(text()).toContain("Merchant program"));
    expect(field("templateId").value).toBe("double-sided");
    expect(text()).toContain("Slot in use");
    expect(requests(post)).toHaveLength(1);
  });

  it("memberCatalog: switching to a native-only Sandbox drops the Live catalog and draft", async () => {
    member.role = "member";
    core[`GET ${acmePath}`] = admitted;
    core[catalog] = () => [campaign];
    core[`GET ${acmePath}_sandbox`] = () => ({
      ...project, id: "prj_acme_sandbox", environment: "sandbox", liveProjectId: "prj_acme",
      slug: "acme-sandbox", counterpartId: "prj_acme",
    });
    core[`GET ${acmePath}_sandbox/programs`] = () => [];
    core[`GET ${acmePath}_sandbox/analytics/period`] = periodReport;
    const router = await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Merchant program"));
    click(button("New partner program"));
    enter(field("name"), "Live draft");
    await act(() => router.navigate({ href: "/ws_a/prj_acme_sandbox/programs" }));
    await waitFor(() => expect(text()).toContain("No programs yet"));
    expect(text()).not.toMatch(/Merchant program|New partner program|Create partner program|New program|Browse templates/);
    expect(requests(`GET ${acmePath}_sandbox/partner/catalog`)).toEqual([]);
  });

  it("tell that the Project has no Program", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs"] = () => [];
    await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("No programs yet"));
  });

  it("open the template gallery from New program, and a template's details", async () => {
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    const router = await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Spring referrals"));
    click(find("a", "New program"));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/ws_a/prj_acme/programs/new",
      ),
    );
    await waitFor(() => expect(text()).toContain("Give $20, get $20"));
    // Each card shows its rewards as chips and the apps known for it.
    expect(text()).toContain("New customer$20 account credit");
    // Each example app shows the first letter of its name on a tile.
    expect(text()).toContain("LikeAAirbnbUUber");
    expect(text()).toContain("Start from scratch");
    // The goal filter keeps the templates that drive it.
    click(button("Recurring revenue"));
    expect(text()).toContain("Reward the signup and the sale");
    expect(text()).not.toContain("Give $20, get $20");
    click(button("Repeat purchases"));
    expect(text()).toContain("Cashback on every purchase");
    expect(text()).not.toContain("Give $20, get $20");
    click(button("Any goal"));
    click(find<HTMLButtonElement>('button[aria-label^="Give $20, get $20:"]'));
    await waitFor(() => expect(text()).toContain("What people earn"));
    expect(text()).toContain(
      "When a referred customer signs up, the referred customer earns $20 in account credit, once per referred customer.",
    );
    click(button("Use this template"));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        template: "give-get-credit",
        step: "basics",
      }),
    );
  });

  it("set up a template step by step, then create the Program with its Widget and rewards in one call and go live", async () => {
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/programs"] = () => ({
      ...program,
      id: "program-new",
      name: "Give $20, get $20",
      status: "draft",
    });
    core[
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-new/publish"
    ] = () => ({
      ...program,
      id: "program-new",
      name: "Give $20, get $20",
      status: "active",
    });
    const router = await open(
      "/ws_a/prj_acme/programs/new?template=give-get-credit&step=basics",
    );
    await waitFor(() => expect(field("name").value).toBe("Give $20, get $20"));
    // An invalid landing page keeps the operator on the step; an empty one
    // shares codes instead.
    enter(field("landingPageUrl"), "acme signup");
    click(button("Continue"));
    expect(text()).toContain(
      "Enter the page where referred people land, starting with https://.",
    );
    expect(router.state.location.search.step).toBe("basics");
    enter(field("landingPageUrl"), "https://acme.example.test/signup");
    click(button("Continue"));
    await waitFor(() =>
      expect(text()).toContain("What do referrers and friends earn?"),
    );
    // The example plays the rewards out on one customer, in order.
    expect(text()).toContain(
      "When Ben signs up, Ben gets $20 in account credit.",
    );
    expect(text()).toContain(
      "When Ben pays $100, Ana gets $20 in account credit.",
    );
    click(button("Continue"));
    await waitFor(() => expect(text()).toContain("Make the Widget yours"));
    click(button("Continue"));
    await waitFor(() =>
      expect(text()).toContain(
        "Nothing is saved until you save a draft or go live.",
      ),
    );
    expect(text()).toContain("Rewards (2)");
    // Nothing is saved before Save as draft or Go live.
    expect(
      requests("POST /apps/v1/workspaces/ws_a/projects/prj_acme/programs"),
    ).toEqual([]);
    click(button("Go live"));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/ws_a/prj_acme/programs/program-new",
      ),
    );
    expect(router.state.location.search).toEqual({ tab: "tracking" });
    await waitFor(() =>
      expect(text()).toContain(
        "Give $20, get $20 is live. Install the Widget next.",
      ),
    );
    // Go live creates the draft, then publishes it.
    expect(
      requests(
        "POST /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-new/publish",
      ),
    ).toHaveLength(1);
    const created = requests(
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/programs",
    );
    expect(created).toHaveLength(1);
    expect(created[0]?.body).toMatchObject({
      name: "Give $20, get $20",
      kind: "referral",
      landingPageUrl: "https://acme.example.test/signup",
      widgetConfig: {
        title: "Give $20, get $20",
        launcher: { text: "Give $20" },
      },
    });
    expect((created[0]?.body as { rules: unknown[] }).rules).toEqual([
      {
        name: "Referrer credit",
        purpose: "primary",
        eventType: "purchase",
        beneficiaryRole: "referrer",
        terms: expect.objectContaining({
          benefitKind: "credit",
          calculation: "fixed",
          fixedAmountMinor: "2000",
          currency: "USD",
        }) as unknown,
      },
      expect.objectContaining({
        name: "Welcome credit",
        eventType: "signup",
        beneficiaryRole: "referee",
      }),
    ]);
    // Nothing is saved after the Program: its Widget and rules came with it.
    expect(
      requests("POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules"),
    ).toEqual([]);
    expect(
      requests(
        "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-new/config",
      ),
    ).toEqual([]);
  });

  it("create no Program when a reward is refused, keep the setup, and create it on retry", async () => {
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    // Core creates the Program with its rules in one transaction, so a
    // refused rule refuses the whole Program.
    let refuse = true;
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/programs"] = (
      body,
    ) =>
      refuse && (body as { rules?: unknown[] }).rules?.length
        ? json(400, {
            error: {
              code: "VALIDATION_ERROR",
              message: "Rule refused.",
              details: [
                {
                  path: "rules.0.terms.fixedAmountMinor",
                  message: "Too high.",
                },
              ],
            },
          })
        : { ...program, id: "program-new" };
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules"] =
      () => json(409, { error: { code: "CONFLICT", message: "Rule exists." } });
    const router = await open(
      "/ws_a/prj_acme/programs/new?template=cash-per-customer&step=basics",
    );
    await waitFor(() => expect(field("landingPageUrl").value).toBe(""));
    enter(field("landingPageUrl"), "https://acme.example.test");
    for (const heading of [
      "What do referrers and friends earn?",
      "Make the Widget yours",
      "Check and create",
    ]) {
      click(button("Continue"));
      await waitFor(() => expect(find("h2").textContent).toBe(heading));
    }
    click(button("Save as draft"));
    // The error names the refused reward.
    await waitFor(() =>
      expect(text()).toContain('Rule refused. "Referral bounty": Too high.'),
    );
    expect(router.state.location.pathname).toBe("/ws_a/prj_acme/programs/new");
    expect(router.state.location.search.step).toBe("review");
    expect(
      requests("POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules"),
    ).toEqual([]);
    expect(button("Save as draft").disabled).toBe(false);
    // Everything the operator entered is kept: a retry sends the same
    // Program, and nothing is typed again.
    refuse = false;
    click(button("Save as draft"));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/ws_a/prj_acme/programs/program-new",
      ),
    );
    const [refused, created] = requests(
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/programs",
    );
    expect(created?.body).toEqual(refused?.body);
    expect(created?.body).toMatchObject({
      landingPageUrl: "https://acme.example.test",
    });
  });

  it("refuse a 21st reward in the setup, as program.create takes at most 20", async () => {
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    await open(
      "/ws_a/prj_acme/programs/new?template=cash-per-customer&step=rewards",
    );
    await waitFor(() => expect(text()).toContain("Add a reward"));
    for (let added = 0; added < 20; added += 1) click(button("Add a reward"));
    click(button("Continue"));
    expect(text()).toContain("A Program starts with at most 20 rewards.");
    expect(
      requests("POST /apps/v1/workspaces/ws_a/projects/prj_acme/programs"),
    ).toEqual([]);
  });

  it("rate each reward and show what a referred customer costs, against the order value", async () => {
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    await open(
      "/ws_a/prj_acme/programs/new?template=give-get-credit&step=rewards",
    );
    await waitFor(() =>
      expect(text()).toContain(
        "Each referred customer costs about $40 in rewards, 40% of a $100 first order.",
      ),
    );
    expect(text()).toContain("Good · 20%");
    enter(field("orderValue"), "500");
    expect(text()).toContain(
      "Each referred customer costs about $40 in rewards, 8% of a $500 first order.",
    );
    expect(text()).toContain("Low · 4%");
    expect(text()).toContain(
      "When Ben pays $500, Ana gets $20 in account credit.",
    );
  });

  it("keep the landing page and currency when the operator picks another template", async () => {
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    const router = await open(
      "/ws_a/prj_acme/programs/new?template=give-get-credit&step=basics",
    );
    await waitFor(() => expect(field("name").value).toBe("Give $20, get $20"));
    enter(field("landingPageUrl"), "https://acme.example.test/join");
    click(button("Choose another template"));
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    await waitFor(() => expect(text()).toContain("A free month for both"));
    click(
      find<HTMLButtonElement>('button[aria-label^="A free month for both:"]'),
    );
    await waitFor(() => expect(text()).toContain("Use this template"));
    click(button("Use this template"));
    await waitFor(() =>
      expect(field("landingPageUrl").value).toBe(
        "https://acme.example.test/join",
      ),
    );
    // The name was the old template's, so the new template names it.
    expect(field("name").value).toBe("A free month for both");
  });

  it("set up a loyalty Program from scratch without a Widget step", async () => {
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    await open("/ws_a/prj_acme/programs/new?template=scratch-loyalty");
    await waitFor(() => expect(text()).toContain("Name your Program"));
    const steps = find("nav[aria-label='Setup steps']").textContent;
    expect(steps).toContain("Rewards");
    expect(steps).toContain("Review");
    expect(steps).not.toContain("Widget");
    expect(field("name").value).toBe("");
  });

  it("shows a full 30-day program count beyond the first 250 referrals", async () => {
    await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Referred signups, last 30 days251"));
    expect(text()).toContain("$1,234.56");
  });

  it("let a member fill the setup but not create the Program", async () => {
    member.role = "member";
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    await open(
      "/ws_a/prj_acme/programs/new?template=give-get-credit&step=review",
    );
    await waitFor(() =>
      expect(text()).toContain("Only a Workspace owner or admin can create it"),
    );
    expect(text()).toContain(
      "Only a Workspace owner or admin can create a native Program.",
    );
    expect(button("Go live").disabled).toBe(true);
    expect(button("Save as draft").disabled).toBe(true);
  });

  it("say when the templates could not load, retry, and still offer a blank Program", async () => {
    // No templates route: core answers 404.
    await open("/ws_a/prj_acme/programs/new");
    await waitFor(() =>
      expect(text()).toContain(
        "Templates could not load. You can still start from scratch.",
      ),
    );
    expect(text()).not.toContain("No template matches");
    expect(text()).toContain("Start from scratch");
    core["GET /apps/v1/workspaces/ws_a/program-templates"] = () =>
      programTemplates;
    click(button("Try again"));
    await waitFor(() => expect(text()).toContain("Give $20, get $20"));
    expect(text()).not.toContain("Templates could not load");
  });

  it("check the Program settings before saving, and say when only the name was saved", async () => {
    core[
      "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/name"
    ] = () => program;
    core[
      "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/config"
    ] = () =>
      json(409, { error: { code: "CONFLICT", message: "Config changed." } });
    await open("/ws_a/prj_acme/programs/program-a?tab=settings");
    await waitFor(() => expect(field("name").value).toBe("Spring referrals"));
    // The save bar submits through the form, so an invalid URL stops it.
    enter(field("landingPageUrl"), "not a url");
    await waitFor(() => expect(button("Save changes")).toBeTruthy());
    click(button("Save changes"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    // Nothing was sent, so nothing failed either.
    expect(document.querySelector("[data-sonner-toast]")).toBeNull();
    enter(field("name"), "Autumn referrals");
    enter(field("landingPageUrl"), "https://acme.example.test/invite");
    click(button("Save changes"));
    await waitFor(() =>
      expect(text()).toContain(
        "The name was saved, but the landing page was not: Config changed.",
      ),
    );
    expect(
      requests(
        "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/name",
      ),
    ).toHaveLength(1);
    // The unsaved landing page stays for another try.
    expect(field("landingPageUrl").value).toBe(
      "https://acme.example.test/invite",
    );
  });

  it("show the not-found view for a Project of another Workspace", async () => {
    await open("/ws_a/beta/programs");
    await waitFor(() =>
      expect(text()).toContain("This page could not be found."),
    );
  });
});

describe("Program setup", () => {
  it("opens on the Overview with the counts of the Program", async () => {
    await open("/ws_a/prj_acme/programs/program-a");
    await waitFor(() => expect(text()).toContain("Customers enrolled"));
    // The counts of `analytics.summary`: enrollments and earned rewards.
    await waitFor(() => expect(text()).toContain("Can share a link3"));
    expect(text()).toContain("1 in all");
    expect(
      find('nav[aria-label="Program sections"] a[aria-current="page"]')
        .textContent,
    ).toBe("Overview");
    await waitFor(() =>
      expect(text()).toContain(
        "When a referred customer makes a purchase, the referrer earns $25.00 in cash, once per referred customer.",
      ),
    );
  });

  it("goes live only when the checks pass, then pauses, resumes, and ends the Program", async () => {
    const base =
      "/apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a";
    let current = { ...program, status: "draft", startDate: null };
    let problems = [
      { code: "no_referrer_rule", message: "Add a reward for referrers." },
    ];
    core[`GET ${base}`] = () => current;
    core[`GET ${base}/readiness`] = () => ({
      programId: "program-a",
      status: current.status,
      ready: problems.length === 0,
      problems,
    });
    for (const [action, status] of [
      ["publish", "active"],
      ["pause", "paused"],
      ["resume", "active"],
      ["end", "ended"],
    ] as const)
      core[`POST ${base}/${action}`] = () => {
        current = { ...current, status };
        return current;
      };
    const dialogButton = (label: string) =>
      find<HTMLButtonElement>('[role="alertdialog"] button', label);
    await open("/ws_a/prj_acme/programs/program-a");
    await waitFor(() => expect(text()).toContain("This Program is a draft"));
    // A failed check blocks Go live and says what to fix.
    click(button("Go live"));
    await waitFor(() =>
      expect(text()).toContain("Add a reward for referrers."),
    );
    expect(dialogButton("Go live").disabled).toBe(true);
    click(dialogButton("Close"));
    problems = [];
    await queryClient.invalidateQueries();
    click(button("Go live"));
    await waitFor(() =>
      expect(text()).toContain("Rewards, landing page, and delivery are set."),
    );
    await waitFor(() => expect(dialogButton("Go live").disabled).toBe(false));
    click(dialogButton("Go live"));
    await waitFor(() => expect(button("Pause")).toBeTruthy());
    expect(requests(`POST ${base}/publish`)).toHaveLength(1);
    // Pause asks first; Resume does not.
    click(button("Pause"));
    click(dialogButton("Pause program"));
    await waitFor(() => expect(text()).toContain("This Program is paused"));
    click(button("Resume"));
    await waitFor(() => expect(button("Pause")).toBeTruthy());
    expect(requests(`POST ${base}/resume`)).toHaveLength(1);
    // End is in the settings, behind the Program's name.
    click(find('nav[aria-label="Program sections"] a', "Settings"));
    await waitFor(() => expect(button("End program")).toBeTruthy());
    click(button("End program"));
    await waitFor(() =>
      expect(dialogButton("End program").disabled).toBe(true),
    );
    enter(find<HTMLInputElement>("#end-program-name"), "Spring referrals");
    await waitFor(() =>
      expect(dialogButton("End program").disabled).toBe(false),
    );
    click(dialogButton("End program"));
    await waitFor(() => expect(text()).toContain("This Program ended"));
    expect(requests(`POST ${base}/end`)).toHaveLength(1);
  });

  it("renames the Program for an owner", async () => {
    core[
      "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/name"
    ] = () => program;
    await open("/ws_a/prj_acme/programs/program-a?tab=settings");
    await waitFor(() => expect(field("name").value).toBe("Spring referrals"));
    enter(field("name"), "Autumn referrals");
    await waitFor(() => expect(button("Save changes")).toBeTruthy());
    click(button("Save changes"));
    await waitFor(() =>
      expect(
        requests(
          "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/name",
        ),
      ).toEqual([{ query: {}, body: { name: "Autumn referrals" } }]),
    );
    // The landing page did not change, so the config is not saved.
    expect(
      requests(
        "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/config",
      ),
    ).toEqual([]);
  });

  it("saves a new landing page in the Program config", async () => {
    core[
      "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/config"
    ] = () => program;
    await open("/ws_a/prj_acme/programs/program-a?tab=settings");
    await waitFor(() =>
      expect(field("landingPageUrl").value).toBe(
        "https://acme.example.test/signup",
      ),
    );
    enter(field("landingPageUrl"), "https://acme.example.test/invite");
    await waitFor(() => expect(button("Save changes")).toBeTruthy());
    click(button("Save changes"));
    await waitFor(() =>
      expect(
        requests(
          "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/config",
        ),
      ).toEqual([
        {
          query: {},
          body: {
            config: {
              ...program.config,
              brandConfig: {
                landingPageUrl: "https://acme.example.test/invite",
              },
            },
          },
        },
      ]),
    );
  });

  it("creates a reward rule with its first reward terms", async () => {
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules"] =
      () => published;
    await open("/ws_a/prj_acme/programs/program-a?tab=rules");
    await waitFor(() =>
      expect(
        find<HTMLInputElement>('input[aria-label="Rule name"]').value,
      ).toBe("Launch reward"),
    );
    click(button("Add reward rule"));
    const form = field("changeNote").closest("form");
    enter(field("name", form), "Bonus");
    enter(field("purpose", form), "bonus");
    enter(field("changeNote", form), "Launch");
    submit(button("Create reward rule"));
    await waitFor(() =>
      expect(
        requests(
          "POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules",
        ),
      ).toEqual([
        {
          query: {},
          body: {
            programId: "program-a",
            name: "Bonus",
            purpose: "bonus",
            eventType: "purchase",
            beneficiaryRole: "referrer",
            terms: {
              benefitKind: "cash",
              calculation: "fixed",
              durationMode: "once",
              enabled: true,
              changeNote: "Launch",
              fixedAmountMinor: "1000",
              currency: "USD",
              currencyExponent: 2,
              roundingPolicy: "half_up",
              refundPolicy: "proportional",
            },
          },
        },
      ]),
    );
    await waitFor(() => expect(text()).toContain("Reward saved."));
  });

  it("creates a reward rule for the referred customer, who takes no cash", async () => {
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules"] =
      () => published;
    await open("/ws_a/prj_acme/programs/program-a?tab=rules");
    await waitFor(() =>
      expect(
        find<HTMLInputElement>('input[aria-label="Rule name"]').value,
      ).toBe("Launch reward"),
    );
    click(button("Add reward rule"));
    const form = field("changeNote").closest("form");
    enter(field("name", form), "Welcome credit");
    enter(field("role", form), "referee");
    // Cash is not offered to the referred customer.
    expect(field("kind", form).value).toBe("credit");
    expect(
      find("option", "cash (referrer only)").hasAttribute("disabled"),
    ).toBe(true);
    enter(field("changeNote", form), "Launch");
    submit(button("Create reward rule"));
    await waitFor(() =>
      expect(
        requests(
          "POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules",
        )[0]?.body,
      ).toMatchObject({
        name: "Welcome credit",
        beneficiaryRole: "referee",
        terms: { benefitKind: "credit" },
      }),
    );
  });

  it("creates a referrer rule on a custom event, and links to the referral events", async () => {
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules"] =
      () => published;
    await open("/ws_a/prj_acme/programs/program-a?tab=rules");
    await waitFor(() =>
      expect(
        find<HTMLInputElement>('input[aria-label="Rule name"]').value,
      ).toBe("Launch reward"),
    );
    click(button("Add reward rule"));
    const form = field("changeNote").closest("form");
    enter(field("name", form), "Demo bonus");
    enter(field("eventChoice", form), "custom");
    enter(field("event", form), "custom_demo_booked");
    expect(form?.textContent).toContain(
      "A custom event pays when the referred customer sends it after their referral starts.",
    );
    expect(find("a", "Manage referral events").getAttribute("href")).toBe(
      "/ws_a/prj_acme/settings/general",
    );
    enter(field("changeNote", form), "Launch");
    submit(button("Create reward rule"));
    await waitFor(() =>
      expect(
        requests(
          "POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules",
        )[0]?.body,
      ).toMatchObject({
        name: "Demo bonus",
        eventType: "custom_demo_booked",
        beneficiaryRole: "referrer",
        terms: { durationMode: "once" },
      }),
    );
  });

  it("publishes new terms of a rule from its latest terms", async () => {
    core[
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules/rule-a/terms"
    ] = () => published;
    await open("/ws_a/prj_acme/programs/program-a?tab=rules");
    await waitFor(() => expect(field("amount").value).toBe("25.00"));
    expect(() => button("Publish changes")).toThrow();
    enter(field("amount"), "30.00");
    enter(field("changeNote"), "Raise");
    submit(button("Publish changes"));
    await waitFor(() =>
      expect(
        requests(
          "POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules/rule-a/terms",
        ),
      ).toEqual([
        {
          query: {},
          body: {
            terms: expect.objectContaining({
              calculation: "fixed",
              fixedAmountMinor: "3000",
              changeNote: "Raise",
            }) as unknown,
          },
        },
      ]),
    );
  });

  it("renames a reward rule", async () => {
    core[
      "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules/rule-a/name"
    ] = () => ({
      ruleId: "rule-a",
      name: "Spring reward",
    });
    await open("/ws_a/prj_acme/programs/program-a?tab=rules");
    await waitFor(() =>
      expect(
        find<HTMLInputElement>('input[aria-label="Rule name"]').value,
      ).toBe("Launch reward"),
    );
    const ruleName = find<HTMLInputElement>('input[aria-label="Rule name"]');
    expect(ruleName.value).toBe("Launch reward");
    enter(ruleName, "Spring reward");
    submit(ruleName);
    await waitFor(() =>
      expect(
        requests(
          "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules/rule-a/name",
        ),
      ).toEqual([{ query: {}, body: { name: "Spring reward" } }]),
    );
    await waitFor(() => expect(text()).toContain("Rule renamed."));
    // The rules load again after the change.
    expect(
      requests(
        "GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/benefit-rules",
      ),
    ).toHaveLength(2);
  });

  it("publishes a percentage for a fixed number of months", async () => {
    core[
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules/rule-a/terms"
    ] = () => published;
    await open("/ws_a/prj_acme/programs/program-a?tab=rules");
    await waitFor(() => expect(field("amount").value).toBe("25.00"));
    enter(field("unit"), "percent");
    enter(field("rate"), "15");
    enter(field("duration"), "fixed");
    enter(field("months"), "12");
    enter(field("changeNote"), "Share revenue");
    submit(button("Publish changes"));
    await waitFor(() =>
      expect(
        requests(
          "POST /apps/v1/workspaces/ws_a/projects/prj_acme/benefit-rules/rule-a/terms",
        ),
      ).toEqual([
        {
          query: {},
          body: {
            terms: {
              benefitKind: "cash",
              calculation: "percentage",
              rateBps: 1500,
              durationMode: "fixed",
              durationMonths: 12,
              enabled: true,
              changeNote: "Share revenue",
              roundingPolicy: "half_up",
              refundPolicy: "proportional",
            },
          },
        },
      ]),
    );
  });

  it("keeps the unpublished edits of one Program off another", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-b"] =
      () => ({
        ...program,
        id: "program-b",
        name: "Autumn referrals",
      });
    core[
      "GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-b/benefit-rules"
    ] = () => [];
    const router = await open("/ws_a/prj_acme/programs/program-b?tab=rules");
    await waitFor(() => expect(text()).toContain("No reward rules yet"));
    const openProgram = (id: string) =>
      act(() =>
        router.navigate({
          to: "/$workspaceId/$projectId/programs/$id",
          params: { workspaceId: "ws_a", projectId: "prj_acme", id },
          search: { tab: "rules" },
        }),
      );
    await openProgram("program-a");
    await waitFor(() => expect(field("amount").value).toBe("25.00"));
    enter(field("amount"), "40.00");
    await waitFor(() => expect(button("Publish changes")).toBeTruthy());
    // Program B is in the cache, so its page shows at once.
    await openProgram("program-b");
    await waitFor(() => expect(text()).toContain("Autumn referrals"));
    expect(text()).toContain("No reward rules yet");
    expect(() => button("Publish changes")).toThrow();
  });

  it("show the reward rules read-only to a member", async () => {
    member.role = "member";
    await open("/ws_a/prj_acme/programs/program-a?tab=rules");
    await waitFor(() =>
      expect(text()).toContain(
        "Only a Workspace owner or admin can change reward rules.",
      ),
    );
    await waitFor(() => expect(field("amount").disabled).toBe(true));
    expect(text()).not.toContain("Add reward rule");
    expect(text()).not.toContain("Rename");
  });

  it("show the installation with the Project and Program IDs", async () => {
    await open("/ws_a/prj_acme/programs/program-a?tab=tracking");
    await waitFor(() => expect(text()).toContain("Is it connected?"));
    expect(text()).toContain("prj_acme");
    // The Widget install steps are in the Widget tab.
    expect(text()).not.toContain("widget.v1.js");
    // The landing script captures the click; the signup identifies the
    // browser with its handle cookie, and the Widget waits for no capture.
    expect(text()).toContain(
      '<script src="http://localhost:3005/attribution.v1.js" data-api-url="https://api.example.test"></script>',
    );
    // Each snippet calls the API origin of the build.
    expect(text()).toContain(
      "fetch('https://api.example.test/v1/track/events'",
    );
    expect(text()).not.toContain("localhost:3001");
    expect(text()).toContain("...(handle && { identify: { handle } })");
    expect(text()).not.toContain("RefRefAttribution");
  });

  it("show the stored Widget design and save a change", async () => {
    core[
      "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/config"
    ] = () => program;
    await open("/ws_a/prj_acme/programs/program-a?tab=widget");
    await waitFor(() =>
      expect(find<HTMLInputElement>("#title").value).toBe("Stored title"),
    );
    // The install steps of the Widget follow its design. The page snippet
    // names no Program; the token does.
    expect(text()).toContain("token: await widgetToken(),");
    expect(text()).toContain("apiUrl: 'https://api.example.test'");
    expect(text()).toContain(
      '<script src="http://localhost:3005/widget.v1.js"></script>',
    );
    click(button("Show the token code"));
    await waitFor(() => expect(text()).toContain("programId: 'program-a'"));
    expect(text()).not.toContain("You have unsaved design changes");
    // Discard returns to the stored design.
    enter(find<HTMLInputElement>("#title"), "Draft title");
    await waitFor(() =>
      expect(text()).toContain("You have unsaved design changes"),
    );
    click(button("Discard"));
    expect(find<HTMLInputElement>("#title").value).toBe("Stored title");
    // The save bar leaves after its exit animation.
    await waitFor(() =>
      expect(text()).not.toContain("You have unsaved design changes"),
    );
    enter(find<HTMLInputElement>("#title"), "New title");
    await waitFor(() =>
      expect(text()).toContain("You have unsaved design changes"),
    );
    click(button("Save design changes"));
    await waitFor(() =>
      expect(
        requests(
          "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/config",
        ),
      ).toEqual([
        {
          query: {},
          body: {
            config: {
              ...program.config,
              widgetConfig: {
                ...widgetConfig,
                title: "New title",
              },
            },
          },
        },
      ]),
    );
    await waitFor(() => expect(text()).toContain("Widget design saved"));
    // The saved config loads again, so that a later save starts from it.
    await waitFor(() =>
      expect(
        requests(
          "GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a",
        ),
      ).toHaveLength(2),
    );
  });

  it("import a theme from pasted CSS, turn off the badge, and save both", async () => {
    core[
      "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/config"
    ] = () => program;
    await open("/ws_a/prj_acme/programs/program-a?tab=widget");
    await waitFor(() =>
      expect(find<HTMLInputElement>("#title").value).toBe("Stored title"),
    );
    click(button("Import"));
    enter(
      find<HTMLTextAreaElement>("#themeCss"),
      ":root { --primary: #c2410c; --radius: 0.5rem; --chart-1: #000; } .dark { --primary: oklch(0.7 0.16 45); }",
    );
    click(button("Import theme"));
    await waitFor(() =>
      expect(text()).toContain(
        "Took 2 colors and the radius. Not used by the Widget: --chart-1.",
      ),
    );
    const badge = badgeSwitch();
    expect(badge.hasAttribute("data-disabled")).toBe(false);
    click(badge);
    click(button("Save design changes"));
    await waitFor(() =>
      expect(
        requests(
          "PUT /apps/v1/workspaces/ws_a/projects/prj_acme/programs/program-a/config",
        ),
      ).toEqual([
        {
          query: {},
          body: {
            config: {
              ...program.config,
              widgetConfig: {
                ...widgetConfig,
                showBadge: false,
                theme: {
                  ...widgetConfig.theme,
                  radius: 8,
                  overrides: {
                    light: { primary: "#c2410c" },
                    dark: { primary: "oklch(0.7 0.16 45)" },
                  },
                },
              },
            },
          },
        },
      ]),
    );
  });
});

describe("Complete project directories", () => {
  const base = "/ws_a/prj_acme";
  const programId = "program-a";
  const partnerReward = {
    ...record("commission-251"), programId, programName: "Beta", participantId: "participant-a", participantName: "Grace",
    participantEmail: null, participantExternalId: "ext-grace", eventId: "signup-251", eventType: "signup", ruleId: "bonus",
    ruleName: "Welcome bonus", rewardType: "discount", status: "approved", payoutManaged: false, legacyDelivery: true, disbursedAt: null,
    amountMinor: "1000", adjustedMinor: "-200", netMinor: "800", currency: "USD",
  };
  it("Строка 251: last page opens the server ledger detail without loading the other pages", async () => {
    const route = `GET ${acmePath}/rewards/directory`;
    core[route] = (_, url) => ({ total: 256, rows: url.searchParams.get("page") === "26"
      ? Array.from({ length: 6 }, (_, index) => ({ ...reward, id: `reward-${251 + index}` })) : [reward] });
    core[`GET ${acmePath}/rewards/reward-251`] = () => ({ ...reward, id: "reward-251", netAmountMinor: "1234" });
    const router = await open(`${base}/rewards?directory=native`);
    await waitFor(() => expect(button("Last").disabled).toBe(false));
    click(button("Last"));
    await waitFor(() => expect(text()).toContain("reward-251"));
    expect(requests(route).map(row => row.query.page)).toEqual(["1", "26"]);
    click(button("reward-251"));
    await waitFor(() => expect(text()).toContain("12.34"));
    expect(text()).toContain("Purchase details unavailable");
    expect(text()).toContain("Adjustment history unavailable");
    expect(text()).not.toContain("Mark paid");
    expect(router.state.location.search).toMatchObject({ page: 26, detail: "reward-251" });
    await act(async () => router.history.back());
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty("detail"));
    expect(text()).toContain("reward-251");
  });

  it("shows a native reward's own purchase and offsetting adjustments even when its net is unchanged", async () => {
    core[`GET ${acmePath}/rewards/directory`] = () => ({ total: 1, rows: [reward] });
    core[`GET ${acmePath}/rewards/reward-a`] = () => ({
      ...reward,
      history: {
        purchase, adjustmentsComplete: true,
        adjustments: [{ ...adjustment, id: "restored", signedAmountMinor: "500" }, adjustment],
      },
    });
    await open(`${base}/rewards?directory=native&detail=reward-a`);
    await waitFor(() => expect(text()).toContain("$100.00 paid"));
    expect(text()).toContain("$100.00 commissionable");
    const changes = find("dt", "Adjustments").nextElementSibling!;
    expect([...changes.querySelectorAll("li")].map(item => item.textContent)).toEqual([
      expect.stringContaining("$5.00"), expect.stringContaining("-$5.00"),
    ]);
    expect(button("Mark paid")).toBeTruthy();
  });

  it("discloses a truncated native adjustment list even if the loaded adjustments net to zero", async () => {
    core[`GET ${acmePath}/rewards/directory`] = () => ({ total: 1, rows: [reward] });
    core[`GET ${acmePath}/rewards/reward-a`] = () => ({
      ...reward, history: { purchase, adjustmentsComplete: false, adjustments: Array.from({ length: 100 }, (_, i) => ({
        ...adjustment, id: `change-${i}`, signedAmountMinor: i % 2 ? "-500" : "500",
      })) },
    });
    await open(`${base}/rewards?directory=native&detail=reward-a`);
    await waitFor(() => expect(text()).toContain("Older adjustments may be missing"));
  });

  it("Строка 251: private predicates stay in POST, reset the page and survive retry without leaking into history", async () => {
    const route = `POST ${acmePath}/customers/directory`;
    core[route] = () => json(400, { error: { code: "INVALID_REQUEST", message: "Invalid search" } });
    const router = await open(`${base}/participants?directory=native&page=6&size=50`);
    await waitFor(() => expect(button("Retry")).toBeTruthy());
    core[route] = () => ({ rows: [listed(251)], total: 256 });
    click(button("Retry"));
    await waitFor(() => expect(text()).toContain("ext-participant-251"));
    enter(field("email"), "private@example.test");
    enter(field("createdAt"), "2024-02-29");
    submit(button("Apply filters"));
    await waitFor(() => expect(requests(route).at(-1)?.body).toMatchObject({
      page: 1, pageSize: 50, email: "private@example.test", createdAt: "2024-02-29",
    }));
    expect(router.state.location.href).toContain("2024-02-29");
    expect(router.state.location.href).not.toContain("private");
    const saved = router.state.location.href;
    await act(async () => { await router.navigate({ href: `${base}/home` }); });
    await waitFor(() => expect(router.state.location.pathname).toBe(`${base}/home`));
    await act(async () => { await router.navigate({ href: saved }); });
    await waitFor(() => expect(field("createdAt").value).toBe("2024-02-29"));
    expect(field("email").value).toBe("");
    expect(requests(route).at(-1)?.body).toMatchObject({ page: 1, pageSize: 50, createdAt: "2024-02-29" });
    expect(requests(route).at(-1)?.body).not.toHaveProperty("email");
  });

  it("Строка 251: Home keeps native referrer actions, custom units and unknown referral history reachable", async () => {
    core[`GET ${acmePath}/referrals`] = () => [{ ...referral, facts: { referrer, referee, purchaseCount: 0, known: false, revenue: [], rewards: [] } }];
    const router = await open(`${base}/home`);
    await waitFor(() => expect(find(`a[href="${base}/participants"]`).textContent).toContain("Customers"));
    await act(async () => { await router.navigate({ href: `${base}/referrers` }); });
    await waitFor(() => expect(router.state.location.pathname).toBe(`${base}/participants`));
    expect(router.state.location.search).toMatchObject({ segment: "referrers" });
    await act(async () => { await router.navigate({ href: `${base}/referrers/participant-a` }); });
    await waitFor(() => expect(text()).toContain("Program actions"));
    await act(async () => { await router.navigate({ href: `${base}/settings/general` }); });
    await waitFor(() => expect(find("a", "Custom units").getAttribute("href")).toBe(`${base}/settings/custom-units`));
    click(find("a", "Custom units"));
    await waitFor(() => expect(text()).toContain("No custom units yet"));
    await act(async () => { await router.navigate({ href: `${base}/referrals` }); });
    await waitFor(() => expect(text()).toContain("or later"));
  });

  it("Два кода: a member can open an active share link but cannot disable a code", async () => {
    member.role = "member";
    core[`GET ${acmePath}/partner/customers/participant-a`] = () => ({
      referralCount: 0, eventsCount: 0, recentReferrals: [], codes: [{ codeId: "first", programId, code: "firstcode", isActive: true }], links: [],
    });
    await open(`${base}/participants/participant-a?tab=partner`);
    await waitFor(() => expect(find(`a[href="${config.partnerOrigin}/r/firstcode"]`).textContent).toContain("firstcode"));
    expect(text()).not.toContain("Disable firstcode");
  });

  it("Два кода: the selected code changes without hiding the other vanity link", async () => {
    let first = true;
    core[`GET ${acmePath}/partner/customers/participant-a`] = () => ({
      referralCount: 101, eventsCount: 101, recentReferrals: [
        { id: "ref-100", programId, name: null, email: "100@example.test", externalId: "third-100", createdAt: at },
      ],
      codes: [{ codeId: "first", programId, code: "firstcode", isActive: first },
        { codeId: "second", programId, code: "secondcode", isActive: true }],
      links: [{ codeId: "second", productSlug: "beta", slug: "friend" }],
    });
    core[`PATCH ${acmePath}/partner/codes/first`] = () => {
      first = false;
      return { codeId: "first", isActive: false };
    };
    await open(`${base}/participants/participant-a?tab=partner`);
    await waitFor(() => expect(text()).toContain("101"));
    expect(text()).toContain("100@example.test");
    expect(text()).toContain("third-100");
    expect(find('a[href*="ref-100"]').getAttribute("href")).not.toContain("example.test");
    click(button("Disable firstcode"));
    await waitFor(() => expect(button("Enable firstcode")).toBeTruthy());
    expect(find(`a[href="${config.partnerOrigin}/r/beta/friend"]`).textContent).toContain("friend");
    expect(document.querySelector(`a[href="${config.partnerOrigin}/r/firstcode"]`)).toBeNull();
  });

  it.each([false, true])("Решение или выплата: a confirmed delivery cannot be submitted twice, managed cash links to payouts (concurrent: %s)", async concurrent => {
    const deliver = `POST ${acmePath}/partner/commissions/commission-251/disburse`;
    let delivered = false;
    const row = () => delivered ? { ...partnerReward, status: "disbursed", disbursedAt: at } : partnerReward;
    core[`GET ${acmePath}/partner/rewards`] = () => ({ rows: [row(), { ...partnerReward, id: "cash", rewardType: "cash", payoutManaged: true }], total: 2 });
    core[`GET ${acmePath}/partner/rewards/commission-251`] = () => ({ ...row(),
      metadata: { couponCode: "REF-A0B123", validUntil: concurrent ? "2027-01-21" : "2027-01-21T00:00:00.000Z", minPurchaseAmount: 50 } });
    core[deliver] = () => {
      delivered = true;
      if (concurrent) return json(409, { error: { code: "CONFLICT", message: "Another operator completed delivery" } });
      return { id: partnerReward.id, status: "disbursed", disbursedAt: at, payoutManaged: false };
    };
    vi.stubGlobal("confirm", () => true);
    await open(`${base}/rewards?directory=partner&detail=commission-251`);
    await waitFor(() => expect(button("Mark disbursed")).toBeTruthy());
    expect(text()).toContain("REF-A0B123");
    if (concurrent) expect(text()).toContain("Valid until: 2027-01-21 ·");
    else expect(text()).toMatch(/Valid until: [^·]*2027[^·]*UTC/);
    expect(text()).toContain("Minimum purchase: 50");
    expect(find(`a[href="${base}/payouts"]`).textContent).toContain("Payouts");
    const action = button("Mark disbursed");
    act(() => { action.click(); action.click(); });
    await waitFor(() => expect(text()).toContain("disbursed"));
    await waitFor(() => expect(text()).not.toContain("Mark disbursed"));
    expect(requests(deliver).map(request => request.body)).toEqual([{}]);
  });

  it("Статус без повтора: returning a failed event to pending keeps its outcome and reward", async () => {
    const patch = `PATCH ${acmePath}/partner/events/signup-251`;
    let status = "failed";
    const row = () => ({ ...record("signup-251"), programId, programName: "Beta", participantId: "participant-a",
      participantName: "Grace", participantEmail: null, participantExternalId: "ext-grace", referralId: null,
      definitionId: "signup", eventName: "Signup", eventType: "signup", status, mode: "classic", transport: "web", source: "api", profile: "partner",
      outcome: "processed", schemaVersion: 1, orderId: null, orderAmount: null, orderAmountMinor: null, currency: null, occurredAt: at });
    core[`POST ${acmePath}/partner/activity`] = () => ({ rows: [row()], total: 1, definitions: ["signup", "purchase"] });
    core[`GET ${acmePath}/partner/activity/signup-251`] = () => ({ ...row(), history: [], rewardIds: ["commission-251"] });
    core[patch] = () => {
      status = "pending";
      return { id: "signup-251", status };
    };
    await open(`${base}/developers?tab=events&directory=partner&detail=signup-251`);
    await waitFor(() => expect(button("Return to pending")).toBeTruthy());
    enter(field("reason"), "Checked receipt");
    click(button("Return to pending"));
    await waitFor(() => expect(button("Mark processed")).toBeTruthy());
    expect(requests(patch)[0]?.body).toEqual({ status: "pending", reason: "Checked receipt" });
    expect(text()).toContain("Outcome: processed");
    expect(text()).toContain("commission-251");
    expect(requests(`POST ${acmePath}/partner/events`)).toEqual([]);
  });

  it("Статус без повтора: manual V1 creation validates custom data and leaves transport to the server", async () => {
    const post = `POST ${acmePath}/partner/events`;
    core[`POST ${acmePath}/partner/activity`] = () => ({ rows: [], total: 0, definitions: ["signup", "purchase", "Trial"] });
    core[post] = () => ({ eventId: "trial-1" });
    core[`GET ${acmePath}/partner/activity/trial-1`] = () => ({
      ...record("trial-1"), programId: null, programName: null, participantId: null, participantName: null,
      participantEmail: null, participantExternalId: null, referralId: null, definitionId: "trial", eventName: "Started trial",
      eventType: "Trial", status: "pending", outcome: "processed", mode: "classic", transport: "web", profile: "partner",
      source: "auto", schemaVersion: 1, orderId: null, orderAmount: null, orderAmountMinor: null, currency: null,
      occurredAt: at, history: [], rewardIds: [],
    });
    await open(`${base}/developers?tab=events&directory=partner`);
    await waitFor(() => expect(text()).toContain("Record a V1 event"));
    click(find("summary", "Record a V1 event"));
    const form = button("Record event").closest("form");
    enter(field("eventType", form), "Trial");
    enter(field("customData", form), "[]");
    submit(button("Record event"));
    expect(text()).toContain("Enter a JSON object.");
    expect(requests(post)).toEqual([]);
    enter(field("customData", form), '{"privateTrialValue":42}');
    submit(button("Record event"));
    await waitFor(() => expect(text()).toContain("Started trial"));
    expect(requests(post).map(request => request.body)).toEqual([
      { eventType: "Trial", metadata: { schemaVersion: 1, source: "auto", customData: { privateTrialValue: 42 } } },
    ]);
    expect(text()).toContain("Transport: web");
    expect(text()).not.toContain("privateTrialValue");
  });

  it("Правило без подмены: enrollment refreshes the revision before reordering classic rules", async () => {
    const path = `${acmePath}/partner/programs/program-a`;
    const reorder = `POST ${acmePath}/partner/rules/reorder`;
    let revision = 2;
    core[`GET ${path}`] = () => ({ programId, name: "Season", mode: "classic", templateId: "single-sided",
      version: 1, revision, status: "active", serverTracking: false, rulesEditable: true, currency: "USD", basis: null, period: { startDate: null, endDate: null },
      termsFingerprint: "a".repeat(64), reviewFingerprint: "b".repeat(64), rewardConfig: null, widgetConfig: null, brandConfig: null,
      rules: [1, 2].map(priority => ({ id: `rule-${priority}`, origin: "custom", name: `Bonus ${priority}`, description: null,
        type: "welcome_bonus", priority, isActive: true, config: { amountMinor: 1234 } })) });
    core[`GET ${path}/settings`] = () => ({ programId, name: "Season", mode: "classic", status: "active",
      startDate: null, endDate: null, version: 1, current: true, enabled: revision === 2, fingerprint: "a".repeat(64),
      economics: { currency: "USD" }, effectiveRules: [], termsId: "offer", body: "Original. ".repeat(25), publishedAt: at });
    core[`POST ${path}/self-service`] = () => { revision++; return { enabled: false }; };
    core[reorder] = () => ({ programId, revision: 4, version: 2, status: "active" });
    await open(`${base}/partners/program-a`);
    await waitFor(() => expect(button("Close enrollment")).toBeTruthy());
    const rules = [...document.querySelectorAll("ol li h3")].filter(h => h.textContent.startsWith("Bonus"));
    expect(rules.map(h => h.textContent.split(" · ")[0])).toEqual(["Bonus 2", "Bonus 1"]);
    expect(rules[0]?.closest("li")?.textContent).toMatch(/12[.,]34.*USD/);
    click(button("Close enrollment"));
    await waitFor(() => expect(button("Open enrollment")).toBeTruthy());
    enter(field("order:rule-1"), "9");
    submit(button("Save priorities"));
    await waitFor(() => expect(requests(reorder).map(r => r.body)).toEqual([
      { programId, revision: 3, ruleOrders: [{ ruleId: "rule-1", priority: 9 }] },
    ]));
  });

  it("Правило без подмены: stale edits reload the competing revision instead of replaying", async () => {
    const patch = `PATCH ${acmePath}/partner/rules/bonus`;
    let revision = 2;
    core[`GET ${acmePath}/partner/programs/program-a`] = () => ({ programId, name: "Classic", mode: "classic", templateId: "single-sided",
      version: 1, revision, status: "active", serverTracking: false, rulesEditable: true, currency: null, basis: null, period: { startDate: null, endDate: null },
      termsFingerprint: "a".repeat(64), reviewFingerprint: "b".repeat(64), rewardConfig: null, widgetConfig: null, brandConfig: null,
      rules: [{ id: "bonus", origin: "custom", name: revision === 2 ? "Existing bonus" : "Their change", description: null, type: "welcome_bonus",
        priority: 1, isActive: true, config: { schemaVersion: 1, trigger: { event: "signup" }, participantType: "referee",
          reward: { type: "cash", amount: 5, currency: "USD" } } }] });
    core[patch] = () => {
      revision++;
      return json(409, { error: { code: "CONFLICT", message: "Reload the program" } });
    };
    await open(`${base}/partners/program-a`);
    await waitFor(() => expect(text()).toContain("Existing bonus"));
    click(button("Edit Existing bonus"));
    enter(field("ruleName"), "My change");
    submit(button("Save rule"));
    await waitFor(() => expect(text()).toContain("Their change"));
    expect(document.querySelector('[name="ruleName"]')).toBeNull();
    click(button("Edit Their change"));
    expect(field("ruleName").value).toBe("Their change");
    expect(requests(patch)).toHaveLength(1);
    expect(requests(patch)[0]?.body).toEqual({ programId, revision: 2, name: "My change" });
  });
});

describe("Participants", () => {
  // The Participants page replaces the Customers and Product users pages.
  it.each(["/ws_a/prj_acme/customers", "/ws_a/prj_acme/product-users"])(
    "leave no page at the retired path %s",
    async (path) => {
      await open(path);
      await waitFor(() =>
        expect(text()).toContain("This page could not be found."),
      );
    },
  );

  it("have the Customers sidebar entry", async () => {
    await open("/ws_a/prj_acme/participants");
    await waitFor(() =>
      expect(find("a", "Customers").getAttribute("href")).toBe(
        "/ws_a/prj_acme/participants",
      ),
    );
    const links = [...document.body.querySelectorAll("a")].map((element) =>
      element.textContent.trim(),
    );
    expect(links).not.toContain("Participants");
    expect(links).not.toContain("Product users");
  });

  it("list every loaded customer with a link to the profile", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants"] = (
      _body,
      url,
    ) =>
      url.searchParams.get("offset") === "0"
        ? Array.from({ length: 50 }, (_item, index) => listed(index))
        : [listed(50)];
    await open("/ws_a/prj_acme/participants");
    // A full first page loads the next one; the short second page ends it.
    await waitFor(() => expect(text()).toContain("ext-participant-50"));
    expect(text()).toContain("ext-participant-49");
    expect(text()).toContain("51 customers");
    expect(
      document.body.querySelector(
        'a[href="/ws_a/prj_acme/participants/participant-1"]',
      )?.textContent,
    ).toContain("ext-participant-1");
    expect(
      requests(
        "GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants",
      ).map(({ query }) => query),
    ).toEqual([{ offset: "0" }, { offset: "50" }]);
  });

  it("show the referrals, revenue, and rewards of each customer", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants"] =
      () => [
        { ...referrer, isReferrer: true, isReferee: false },
        { ...referee, isReferrer: false, isReferee: true },
      ];
    await open("/ws_a/prj_acme/participants");
    await waitFor(() => expect(text()).toContain("Who matters most?"));
    await waitFor(() => expect(text()).toContain("$100.00"));
    // Grace referred the Acme group, which paid; Grace earned the reward.
    expect(text()).toContain("1 paid");
    expect(text()).toContain("$25.00");
    // With one Program, the rows do not repeat its name.
    expect(text()).not.toContain("Spring referrals");
    expect(find("a", "Grace").getAttribute("href")).toBe(
      "/ws_a/prj_acme/participants/participant-a",
    );
  });

  it("narrow the customers to a segment and a search from the URL", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants"] =
      () => [
        { ...referrer, isReferrer: true, isReferee: false },
        { ...referee, isReferrer: false, isReferee: true },
      ];
    await open("/ws_a/prj_acme/participants?segment=referred");
    await waitFor(() =>
      expect(text()).toContain("Who joined through a referral?"),
    );
    await waitFor(() => expect(text()).toContain("ext-acme"));
    expect(
      document.body.querySelector(
        'a[href="/ws_a/prj_acme/participants/participant-b"]',
      ),
    ).not.toBeNull();
    // Only the referred customer: Grace referred, and was not referred.
    expect(document.body.querySelectorAll("tbody tr")).toHaveLength(1);
    act(() => root?.unmount());
    await open("/ws_a/prj_acme/participants?q=grace");
    await waitFor(() =>
      expect(
        document.body.querySelector(
          'a[href="/ws_a/prj_acme/participants/participant-a"]',
        ),
      ).not.toBeNull(),
    );
    expect(text()).not.toContain("ext-acme");
    expect(document.body.querySelectorAll("tbody tr")).toHaveLength(1);
    // The segments filter the loaded rows; core gets no filter.
    expect(
      requests(
        "GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants",
      ).every(({ query }) => !("kind" in query)),
    ).toBe(true);
  });

  it("enroll a customer by kind and external ID, then open the profile", async () => {
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/enrollments"] =
      () => ({
        ...enrollmentResult,
        endsAt: null,
      });
    await open("/ws_a/prj_acme/participants");
    await waitFor(() => expect(text()).toContain("ext-participant-1"));
    click(button("Enroll a customer"));
    await waitFor(() => expect(text()).toContain("Name the customer"));
    enter(field("externalId"), "ext-agency");
    submit(button("Enroll customer"));
    await waitFor(() =>
      expect(
        requests("POST /apps/v1/workspaces/ws_a/projects/prj_acme/enrollments"),
      ).toEqual([
        {
          query: {},
          body: {
            participant: { kind: "individual", externalId: "ext-agency" },
            programId: "program-a",
          },
        },
      ]),
    );
    await waitFor(() =>
      expect(text()).toContain("Which Programs is Grace in?"),
    );
  });

  it("do not offer enrollment to a member", async () => {
    member.role = "member";
    await open("/ws_a/prj_acme/participants");
    await waitFor(() => expect(text()).toContain("ext-participant-1"));
    expect(text()).not.toContain("Enroll a customer");
  });

  it("open the first page of the customers of another Project", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants"] = () =>
      Array.from({ length: 10 }, (_item, index) => listed(index));
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme_sandbox"] = () => ({
      ...project,
      id: "prj_acme_sandbox",
      environment: "sandbox",
      liveProjectId: "prj_acme",
      slug: "acme-sandbox",
      counterpartId: "prj_acme",
    });
    core[
      "GET /apps/v1/workspaces/ws_a/projects/prj_acme_sandbox/participants"
    ] = () => [listed(70)];
    const router = await open("/ws_a/prj_acme/participants");
    await waitFor(() => expect(text()).toContain("ext-participant-9"));
    await act(() =>
      router.navigate({
        to: "/$workspaceId/$projectId/participants",
        params: { workspaceId: "ws_a", projectId: "prj_acme_sandbox" },
      }),
    );
    await waitFor(() => expect(text()).toContain("ext-participant-70"));
    expect(text()).not.toContain("ext-participant-9");
    expect(
      requests(
        "GET /apps/v1/workspaces/ws_a/projects/prj_acme_sandbox/participants",
      ).map(({ query }) => query.offset),
    ).toEqual(["0"]);
  });
});

describe("Customer profile", () => {
  it("shows a referrer's memberships, codes, and referrals", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants"] =
      () => [
        { ...referrer, isReferrer: true, isReferee: false },
        { ...referee, isReferrer: false, isReferee: true },
      ];
    await open("/ws_a/prj_acme/participants/participant-a");
    await waitFor(() =>
      expect(text()).toContain("Which Programs is Grace in?"),
    );
    expect(text()).toContain("ext-grace");
    await waitFor(() => expect(text()).toContain("Spring referrals"));
    expect(text()).toContain("Active");
    expect(text()).toContain("GRACE1");
    expect(find("a", "http://localhost:3002/GRACE1")).toBeTruthy();
    expect(find("a", "http://localhost:3002/acme/grace")).toBeTruthy();
    // An owner can enroll and end an enrollment once the actions load.
    await waitFor(() => expect(button("Enroll in a Program")).toBeTruthy());
    expect(button("End")).toBeTruthy();
    click(find("[role=tab]", "Referrals1"));
    await waitFor(() => expect(text()).toContain("Who did Grace refer?"));
    expect(
      document.body.querySelector(
        'a[href="/ws_a/prj_acme/participants/participant-b"]',
      ),
    ).not.toBeNull();
    expect(text()).toContain("Purchased");
  });

  it("continues only this customer's events and outgoing referrals from the preview", async () => {
    const events = Array.from({ length: 101 }, (_, index) => ({
      ...event,
      id: `event-${200 - index}`,
      sourceEventId: `source-${200 - index}`,
      participantId: referrer.id,
      type: index === 100 ? "custom_first_review" : "custom_review",
    }));
    const referrals = Array.from({ length: 101 }, (_, index) => ({
      ...referral,
      id: `referral-${200 - index}`,
      touchId: `touch-${200 - index}`,
      refereeParticipantId: `customer-${200 - index}`,
      bindingEventId: `signup-${200 - index}`,
    }));
    core[`GET ${acmePath}/participants/participant-a`] = () => ({
      participant: referrer,
      enrollments: [enrollment],
      refCodes: [code],
      links: [link],
      referredBy: null,
      referrals: referrals.slice(0, 100),
      events: events.slice(0, 100),
    });
    core[`GET ${acmePath}/purchase-totals`] = (_, url) =>
      url.searchParams.get("participantIds")!.split(",").map(participantId => ({
        participantId, purchaseCount: 0, paid: [],
        known: !["customer-200", "customer-100"].includes(participantId),
        referralCount: participantId === referrer.id ? 101 : 0,
        knownReferralCount: participantId === referrer.id ? 99 : 0,
        paidReferralCount: 0, referredPurchaseCount: 0, referredPaid: [],
      }));
    const eventRoute = `GET ${acmePath}/events`;
    const referralRoute = `GET ${acmePath}/referrals`;
    core[eventRoute] = () => events.slice(100);
    core[referralRoute] = () => referrals.slice(100);
    const router = await open("/ws_a/prj_acme/participants/participant-a?tab=activity");
    await waitFor(() => expect(text()).toContain("Load more events"));
    expect(text()).not.toContain("Sent first_review");
    expect(requests(eventRoute)).toEqual([]);
    expect(requests(referralRoute)).toEqual([]);
    click(button("Load more events"));
    await waitFor(() => expect(text()).toContain("Sent first_review"));
    expect(requests(eventRoute)[0]?.query).toEqual({
      participantId: "participant-a", offset: "0", beforeId: "event-101",
    });
    expect(text()).not.toContain("Load more events");
    click(button("Load more referrals"));
    await waitFor(() => expect(text()).not.toContain("Load more referrals"));
    expect(requests(referralRoute)[0]?.query).toEqual({
      referrerParticipantId: "participant-a", offset: "0", beforeId: "referral-101",
    });
    click(find("[role=tab]", "Referrals101"));
    await waitFor(() =>
      expect(document.querySelector('a[href="/ws_a/prj_acme/participants/customer-100"]')).not.toBeNull(),
    );
    expect(text()).not.toContain("100 newest referrals");
    const historyRow = (id: string) =>
      find(`a[href="/ws_a/prj_acme/participants/${id}"]`).closest("tr")!.textContent;
    await waitFor(() => expect(text()).toContain("2 unknown"));
    expect(historyRow("customer-200")).toContain("or later");
    expect(historyRow("customer-100")).toContain("or later");
    await waitFor(() => expect(historyRow("customer-101")).not.toContain("or later"));
    expect(historyRow("customer-199")).not.toContain("or later");

    // Same subject and cursor values: only Project scope separates the pages.
    const sandbox = "prj_acme_sandbox";
    const path = `/apps/v1/workspaces/ws_a/projects/${sandbox}`;
    core[`GET ${path}`] = () => ({
      ...project,
      id: sandbox,
      environment: "sandbox",
      liveProjectId: project.id,
      slug: "acme-sandbox",
      counterpartId: project.id,
    });
    core[`GET ${path}/participants/participant-a`] = () => ({
      participant: { ...referrer, projectId: sandbox, name: "Robin" },
      enrollments: [],
      refCodes: [],
      links: [],
      referredBy: null,
      referrals: [],
      events: events.slice(0, 100).map((row) => ({ ...row, projectId: sandbox })),
    });
    for (const list of ["participants", "programs", "purchases", "rewards", "purchase-totals"])
      core[`GET ${path}/${list}`] = () => [];
    core[`GET ${path}/events`] = () => [];
    await act(() =>
      router.navigate({
        to: "/$workspaceId/$projectId/participants/$id",
        params: { workspaceId: "ws_a", projectId: sandbox, id: referrer.id },
        search: { tab: "activity" },
      }),
    );
    await waitFor(() => expect(text()).toContain("What has Robin done?"));
    expect(text()).not.toContain("Sent first_review");
    expect(requests(`GET ${path}/events`)).toEqual([]);
    click(button("Load more events"));
    await waitFor(() => expect(text()).not.toContain("Load more events"));
    expect(text()).toContain("Loaded 100 events");
  });

  it("shows who referred a customer, and their events in the activity", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants"] =
      () => [{ ...referrer, isReferrer: true, isReferee: false }];
    await open("/ws_a/prj_acme/participants/participant-b?tab=activity");
    await waitFor(() => expect(text()).toContain("What has ext-acme done?"));
    expect(text()).toContain("Referred by Grace");
    expect(
      document.body.querySelector(
        'a[href="/ws_a/prj_acme/participants/participant-a"]',
      ),
    ).not.toBeNull();
    expect(text()).toContain("Purchased $100.00");
    expect(text()).toContain("Pending");
    // With one Program, the sentence leaves out its name.
    expect(text()).toContain("Referred by Grace");
    expect(text()).not.toContain("in Spring referrals");
  });

  it("shows no change controls to a member", async () => {
    member.role = "member";
    await open("/ws_a/prj_acme/participants/participant-a");
    await waitFor(() =>
      expect(text()).toContain("Which Programs is Grace in?"),
    );
    expect(text()).not.toContain("Enroll in a Program");
    expect(text()).not.toContain("Create a code");
    expect(
      document.body.querySelector('button[aria-label^="End enrollment"]'),
    ).toBeNull();
  });
});

describe("Referrer", () => {
  it("shows the enrollments and share links of a referrer, and ends an enrollment", async () => {
    core[
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/enrollments/enrollment-a/end"
    ] = () => enrollmentResult;
    await open("/ws_a/prj_acme/referrers/participant-a");
    await waitFor(() => expect(text()).toContain("Enroll in Program"));
    expect(text()).toContain("Program actions");
    // The back link opens the customer's profile.
    expect(
      document.body.querySelector(
        'a[href="/ws_a/prj_acme/participants/participant-a"]',
      ),
    ).not.toBeNull();
    // Enrollments in several Programs at once.
    expect(button("Enroll in Program").disabled).toBe(false);
    expect(find("a", "http://localhost:3002/GRACE1")).toBeTruthy();
    expect(find("a", "http://localhost:3002/acme/grace")).toBeTruthy();
    click(button("End enrollment"));
    await waitFor(() =>
      expect(
        requests(
          "POST /apps/v1/workspaces/ws_a/projects/prj_acme/enrollments/enrollment-a/end",
        ),
      ).toEqual([{ query: {}, body: {} }]),
    );
    await waitFor(() => expect(text()).toContain("Enrollment ended."));
    // The participant loads again after the change.
    await waitFor(() =>
      expect(
        requests(
          "GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants/participant-a",
        ),
      ).toHaveLength(2),
    );
  });

  it("enrolls the participant in a Program by its RefRef ID", async () => {
    enrollment.endsAt = at;
    core[
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/participants/participant-a/enrollments"
    ] = () => enrollmentResult;
    await open("/ws_a/prj_acme/referrers/participant-a");
    await waitFor(() => expect(text()).toContain("Spring referrals"));
    submit(button("Enroll in Program"));
    await waitFor(() =>
      expect(
        requests(
          "POST /apps/v1/workspaces/ws_a/projects/prj_acme/participants/participant-a/enrollments",
        ),
      ).toEqual([{ query: {}, body: { programId: "program-a" } }]),
    );
    await waitFor(() => expect(text()).toContain("Enrolled."));
  });

  it("creates a vanity link and shows it", async () => {
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/referral-links"] =
      () => ({
        reflinkId: "link-b",
        refCodeId: "code-a",
        slug: "spring",
        destinationUrl: null,
      });
    await open("/ws_a/prj_acme/referrers/participant-a");
    await waitFor(() => expect(text()).toContain("Create vanity link"));
    enter(field("slug"), "spring");
    submit(button("Create vanity link"));
    await waitFor(() =>
      expect(text()).toContain("Share link: http://localhost:3002/acme/spring"),
    );
    // The taken slug clears for the next link.
    expect(field("slug").value).toBe("");
    expect(
      requests(
        "POST /apps/v1/workspaces/ws_a/projects/prj_acme/referral-links",
      ),
    ).toEqual([{ query: {}, body: { refCodeId: "code-a", slug: "spring" } }]);
  });

  it("creates a share code for a participant without one", async () => {
    core[
      "GET /apps/v1/workspaces/ws_a/projects/prj_acme/participants/participant-a"
    ] = () => ({
      participant: referrer,
      enrollments: [],
      refCodes: [],
      links: [],
      referredBy: null,
      referrals: [],
      events: [],
    });
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/referral-codes"] =
      () => ({
        refCodeId: "code-a",
        participantId: "participant-a",
        programId: "program-a",
        code: "GRACE1",
      });
    await open("/ws_a/prj_acme/referrers/participant-a");
    await waitFor(() => expect(text()).toContain("Create share code"));
    submit(button("Create share code"));
    await waitFor(() =>
      expect(
        requests(
          "POST /apps/v1/workspaces/ws_a/projects/prj_acme/referral-codes",
        ),
      ).toEqual([
        {
          query: {},
          body: { participantId: "participant-a", programId: "program-a" },
        },
      ]),
    );
    await waitFor(() => expect(text()).toContain("Code GRACE1 created."));
  });

  it("shows no change controls to a member", async () => {
    member.role = "member";
    await open("/ws_a/prj_acme/referrers/participant-a");
    await waitFor(() => expect(text()).toContain("Spring referrals"));
    expect(text()).not.toContain("Enroll in Program");
    expect(text()).not.toContain("End enrollment");
    expect(text()).not.toContain("Create vanity link");
    expect(text()).not.toContain("Create share code");
  });
});

describe("Referrers", () => {
  it("open the Customers page's Referrers view from the old Referrers path", async () => {
    const router = await open("/ws_a/prj_acme/referrers");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/ws_a/prj_acme/participants",
      ),
    );
    expect(router.state.location.search).toEqual({ segment: "referrers" });
  });
});

describe("Referrals and Activity", () => {
  it("list the referrals with the referrer and the stage", async () => {
    await open("/ws_a/prj_acme/referrals");
    await waitFor(() => expect(text()).toContain("All referrals"));
    // "Purchased" is also a stat label, so wait for the row itself.
    await waitFor(() =>
      expect(
        document.body.querySelector(
          'a[href="/ws_a/prj_acme/participants/participant-a"]',
        ),
      ).not.toBeNull(),
    );
    expect(text()).toContain("Purchased");
    // With one Program, the page shows no Program column or filter.
    expect(text()).not.toContain("Spring referrals");
    expect(text()).not.toContain("All programs");
    expect(
      requests("GET /apps/v1/workspaces/ws_a/projects/prj_acme/referrals")[0]
        ?.query,
    ).toEqual({
      offset: "0",
    });
  });

  it("show the Program of each referral when the Project has several", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs"] = () => [
      { ...program, enrollmentCount: 3, referralCount: 2 },
      {
        ...program,
        ...record("program-b"),
        name: "Autumn referrals",
        enrollmentCount: 0,
        referralCount: 0,
      },
    ];
    await open("/ws_a/prj_acme/referrals");
    await waitFor(() => expect(text()).toContain("Spring referrals"));
    expect(text()).toContain("All programs");
  });

  it("expand a referral row to its journey", async () => {
    await open("/ws_a/prj_acme/referrals");
    await waitFor(() =>
      expect(
        document.body.querySelector('button[aria-label="Expand row"]'),
      ).not.toBeNull(),
    );
    expect(text()).not.toContain("Journey");
    expect(requests(`GET ${acmePath}/purchases`)).toEqual([]);
    click(find<HTMLButtonElement>('button[aria-label="Expand row"]'));
    await waitFor(() => expect(text()).toContain("invoice invoice-a"));
    expect(text()).toContain("Journey");
    for (const resource of ["purchases", "rewards"])
      expect(requests(`GET ${acmePath}/${resource}`)[0]?.query.referralId).toBe(referral.id);
  });

  it("show a voided reward as voided, with the amount it had", async () => {
    reward.void = rewardVoid;
    reward.netAmountMinor = "0";
    await open("/ws_a/prj_acme/referrals");
    await waitFor(() => expect(text()).toContain("Reward voided"));
    expect(text()).not.toContain("No reward yet");
    click(find<HTMLButtonElement>('button[aria-label="Expand row"]'));
    // The journey shows the earned amount, not the net of 0 after the void.
    await waitFor(() => expect(text()).toContain("$25.00"));
    expect(text()).toContain("Journey");
  });

  it("filter out the referrals of another stage of the URL", async () => {
    await open("/ws_a/prj_acme/referrals?stage=Signed%20up");
    await waitFor(() => expect(text()).toContain("No referrals match"));
    expect(text()).toContain("Stage");
  });

  it("show the referrals of the stage of the URL", async () => {
    await open("/ws_a/prj_acme/referrals?stage=Purchased");
    await waitFor(() =>
      expect(
        document.body.querySelector(
          'a[href="/ws_a/prj_acme/participants/participant-a"]',
        ),
      ).not.toBeNull(),
    );
    expect(text()).not.toContain("No referrals match");
  });

  it("open the Developers event log from the old Activity path", async () => {
    const router = await open("/ws_a/prj_acme/activity");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_a/prj_acme/developers"),
    );
    expect(router.state.location.search).toEqual({ tab: "events" });
  });
});

describe("Rewards", () => {
  it("list the Rewards with money, status, and the calculation", async () => {
    await open("/ws_a/prj_acme/rewards");
    await waitFor(() => expect(text()).toContain("$25.00Cash"));
    expect(text()).toContain("Which rewards did we promise?");
    // Cash is paid by hand, and this Reward is not paid.
    expect(text()).toContain("Not paid yet");
    expect(text()).toContain("Referrer");
    expect(text()).not.toContain("Spring referrals");
    expect(text()).toContain("Earned1");
    expect(text()).toContain("Voided0");
    expect(
      document.body.querySelector(
        'a[href="/ws_a/prj_acme/participants/participant-a"]',
      ),
    ).not.toBeNull();
    click(find("button[aria-label='Expand row']"));
    await waitFor(() => expect(text()).toContain("Launch reward"));
    expect(text()).toContain("Terms v1");
    expect(text()).toContain("Fixed $25.00");
    expect(text()).toContain("$100.00 paid");
    expect(text()).toContain("1 of 1 per referred customer");
  });

  it("void a Reward for an owner, with one operation key for each retry", async () => {
    let attempts = 0;
    core[
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/rewards/reward-a/void"
    ] = () => {
      attempts += 1;
      if (attempts === 1)
        return json(503, {
          error: { code: "INTERNAL_SERVER_ERROR", message: "Try again." },
        });
      reward.void = rewardVoid;
      reward.netAmountMinor = "0";
      return { ...rewardVoid, voidId: "void-a", rewardId: "reward-a" };
    };
    // The Program counts that the Analytics page loaded before the void.
    const summary = consoleQuery(
      "ws_a",
      "analytics.summary",
      { programId: "program-a" },
      "prj_acme",
    );
    await queryClient.fetchQuery(summary);
    await open("/ws_a/prj_acme/rewards");
    await waitFor(() => expect(text()).toContain("Earned1"));
    click(find("[aria-label='Select row']"));
    await waitFor(() => expect(text()).toContain("1 reward selected"));
    // The bulk buttons load on first use.
    await waitFor(() => expect(button("Void…")).toBeTruthy());
    click(button("Void…"));
    await waitFor(() =>
      expect(text()).toContain("Void the reward of participa"),
    );
    click(find("[role='dialog'] [role='combobox']"));
    await waitFor(() => expect(find("[role='option']", "Fraud")).toBeTruthy());
    click(find("[role='option']", "Fraud"));
    enter(
      find<HTMLTextAreaElement>("[role='dialog'] textarea"),
      "Test purchase",
    );
    click(button("Void reward"));
    await waitFor(() => expect(text()).toContain("Try again."));
    click(button("Void reward"));
    await waitFor(() =>
      expect(text()).toContain("Reward voided. A void is final."),
    );
    const [first, second] = requests(
      "POST /apps/v1/workspaces/ws_a/projects/prj_acme/rewards/reward-a/void",
    );
    expect(first).toEqual({
      query: {},
      body: {
        operationKey: expect.any(String) as string,
        reasonCode: "fraud",
        reason: "Test purchase",
      },
    });
    expect(second).toEqual(first);
    // The Rewards load again and show the void.
    await waitFor(() => expect(text()).toContain("Voided1"));
    expect(text()).toContain("Earned0");
    // The Program counts load again when the Analytics page opens.
    expect(queryClient.getQueryState(summary.queryKey)?.isInvalidated).toBe(
      true,
    );
  });

  it("do not offer a void to a member", async () => {
    member.role = "member";
    await open("/ws_a/prj_acme/rewards");
    await waitFor(() => expect(text()).toContain("Earned1"));
    expect(document.body.querySelector("[aria-label='Select row']")).toBeNull();
    expect(text()).not.toContain("Void…");
  });
});

describe("Enrollment at sign-up of a Program", () => {
  const configRoute = `PUT ${acmePath}/programs/program-a/config`;
  const enrollSwitch = () =>
    find('[aria-labelledby="signup-enrollment-label"]');

  it("show the switch on by default, and turn it off with the whole config", async () => {
    let stored = program;
    core[configRoute] = (body) => {
      stored = { ...program, ...(body as Pick<typeof program, "config">) };
      return stored;
    };
    core[`GET ${acmePath}/programs/program-a`] = () => stored;
    await open("/ws_a/prj_acme/programs/program-a?tab=settings");
    await waitFor(() => expect(text()).toContain("Enroll every new customer"));
    expect(enrollSwitch().getAttribute("aria-checked")).toBe("true");
    await waitFor(() =>
      expect(enrollSwitch().hasAttribute("data-disabled")).toBe(false),
    );
    click(enrollSwitch());
    await waitFor(() =>
      expect(requests(configRoute)).toEqual([
        {
          query: {},
          body: { config: { ...program.config, enrollAtSignup: false } },
        },
      ]),
    );
    await waitFor(() =>
      expect(enrollSwitch().getAttribute("aria-checked")).toBe("false"),
    );
  });

  it("show the setting read-only to a member", async () => {
    member.role = "member";
    await open("/ws_a/prj_acme/programs/program-a?tab=settings");
    await waitFor(() => expect(text()).toContain("Enroll every new customer"));
    expect(enrollSwitch().getAttribute("aria-disabled")).toBe("true");
    click(enrollSwitch());
    expect(requests(configRoute)).toEqual([]);
  });
});

describe("Analytics", () => {
  it("Два масштаба: Product is not a conversion rate and a program link never opens the editor", async () => {
    const path = `GET ${acmePath}/partner/performance`;
    core[path] = (_, url) => ({ participants: 2, referrals: url.searchParams.has("programId") ? 1 : 3,
      participantTrend: 0, referralTrend: 50, top: [{ id: "peer", name: "Merchant peer", email: null, referralCount: 1 }],
      series: [{ date: "2026-10-15", referrals: 1 }] });
    const router = await open("/ws_a/prj_acme/analytics?source=partner&partnerProgramId=program-a");
    await waitFor(() => expect(text()).toContain("Merchant peer"));
    expect(requests(path).at(-1)?.query).toEqual({ programId: "program-a", days: "30" });
    expect(find("a", "Rewards").getAttribute("href")).toBe("/ws_a/prj_acme/rewards");
    expect(requests(periodPath)).toEqual([]);
    expect(text()).not.toContain("150.0%");
    click(find("a", "All partner referrals"));
    await waitFor(() => expect(text()).toContain("150.0%"));
    expect(requests(path).at(-1)?.query).toEqual({ days: "30" });
    expect(router.state.location.pathname).toBe("/ws_a/prj_acme/analytics");
  });
  it("Последний день: calendar months use UTC and an empty report differs from an error", async () => {
    const path = `GET ${acmePath}/partner/performance`;
    core[path] = () => json(400, { error: { code: "INVALID_REQUEST", message: "Invalid period" } });
    await open("/ws_a/prj_acme/analytics?source=partner");
    await waitFor(() => expect(button("Retry")).toBeTruthy());
    core[path] = () => ({ participants: 0, referrals: 0, participantTrend: 0, referralTrend: 0,
      top: [], series: [{ date: "2026-09-30", referrals: 0 }] });
    click(button("Retry"));
    await waitFor(() => expect(text()).toContain("No referrals in this period"));
    enter(field("reportRange"), "previous");
    await waitFor(() => expect(requests(path).at(-1)?.query).toEqual({ startDate: "2026-09-01", endDate: "2026-09-30" }));
    enter(field("reportRange"), "custom");
    const count = requests(path).length;
    for (const [from, through] of [["2024-02-29", "2024-02-28"], ["2024-01-01", "2024-12-31"]] as const) {
      enter(field("startDate"), from);
      enter(field("endDate"), through);
      submit(button("Apply dates"));
      await waitFor(() => expect(text()).toContain("Choose 1 to 365 consecutive UTC dates"));
      expect(text()).not.toContain("No referrals in this period");
      expect(requests(path)).toHaveLength(count);
    }
    enter(field("startDate"), "2024-02-28");
    enter(field("endDate"), "2024-02-29");
    submit(button("Apply dates"));
    await waitFor(() => expect(requests(path).at(-1)?.query).toEqual({ startDate: "2024-02-28", endDate: "2024-02-29" }));
  });
  // The fixtures are of 2026-09-28 and the page shows the last 30 days by
  // default, so the tests fix the date of today; the timers stay real.
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-10-15T12:00:00.000Z"),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("show the totals, the chart, and the breakdowns of the Project", async () => {
    await open("/ws_a/prj_acme/analytics");
    await waitFor(() =>
      expect(text()).toContain("Is the program growing, and what drives it?"),
    );
    for (const label of [
      "Referred signups",
      "Attributed revenue",
      "Return on rewards",
    ])
      expect(text()).toContain(label);
    // The breakdowns load in their own chunk, after the page. With one
    // Program they open on the referrers and offer no Program breakdown.
    await waitFor(() => expect(text()).toContain("Who drives revenue?"));
    expect(text()).not.toContain("Which Programs bring referred customers?");
    // The chart reads each value out for screen readers.
    expect(
      find('[role="group"][aria-label^="Referred signups"]').textContent,
    ).toBe("");
    expect(text()).toContain("$1,234.56");
    expect(text()).toContain("24.7×");
    expect(requests(periodPath)[0]?.query).toMatchObject({
      grain: "day", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      end: "2026-10-15T12:00:00.000Z",
    });
    expect(requests("GET /apps/v1/workspaces/ws_a/projects/prj_acme/purchases")).toEqual([]);
    click(find('[role="tab"]', "Top referrers"));
    await waitFor(() => expect(text()).toContain("Who drives revenue?"));
    expect(
      find('a[href="/ws_a/prj_acme/participants/participant-a"]').textContent,
    ).toContain("Grace");
  });

  it("exports all 101 referrers even when only the top 50 are displayed", async () => {
    const report = periodReport();
    const [first] = report.current.byReferrer;
    report.current.byReferrer = Array.from({ length: 101 }, (_, index) => {
      const id = `person-${index}`;
      return {
        ...first!, id, participant: { ...referrer, id, name: `Member ${index}` },
        revenue: [{ currency: "USD", exponent: 2, amount: String(9223372036854775809n - BigInt(index)) }],
      };
    });
    core[periodPath] = () => report;
    await open("/ws_a/prj_acme/analytics");
    await waitFor(() => expect(text()).toContain("Top 50 of 101 referrers"));
    expect(text()).not.toContain("Member 100");
    let exported = "";
    const save = vi.spyOn(csv, "downloadCsv").mockImplementation((_file, rows) => {
      exported = csv.toCsv(rows);
    });
    try {
      click(button("Export CSV"));
      const lines = exported.split("\r\n");
      expect(lines).toHaveLength(102);
      expect(lines[1]).toContain("Member 0,");
      expect(lines[1]).toContain("USD 92233720368547758.09");
      expect(lines.at(-1)).toContain("Member 100,");
    } finally {
      save.mockRestore();
    }
  });

  it("never substitutes a product total for a missing program", async () => {
    core[periodPath] = (_body, url) => url.searchParams.has("programId")
      ? json(404, { error: { code: "NOT_FOUND", message: "Program not found." } })
      : periodReport();
    await open("/ws_a/prj_acme/analytics?program=foreign");
    await waitFor(() => expect(text()).toContain("Program not found."));
    expect(text()).not.toContain("$1,234.56");
    expect(requests(periodPath).map(({ query }) => query.programId)).toEqual(["foreign"]);
  });

  it("keeps the explicit program and snapshot when retrying a failed period", async () => {
    core[periodPath] = () => json(409, { error: { code: "CONFLICT", message: "Report unavailable" } });
    await open("/ws_a/prj_acme/programs/program-a");
    await waitFor(() => expect(text()).toContain("Report unavailable"));
    expect(text()).not.toContain("$1,234.56");
    core[periodPath] = periodReport;
    click(button("Retry report"));
    await waitFor(() => expect(text()).toContain("$1,234.56"));
    expect(requests(periodPath).map(({ query }) => query.programId)).toEqual(["program-a", "program-a"]);
  });

  it("uses only referral rewards for Home return, including a group purchase", async () => {
    await open("/ws_a/prj_acme/home");
    await waitFor(() => expect(text()).toContain("24.7x"));
    expect(text()).toContain("$1,234.56");
  });

  it("break the totals down by Program when the Project has several", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs"] = () => [
      { ...program, enrollmentCount: 3, referralCount: 2 },
      {
        ...program,
        ...record("program-b"),
        name: "Autumn referrals",
        enrollmentCount: 0,
        referralCount: 0,
      },
    ];
    await open("/ws_a/prj_acme/analytics");
    await waitFor(() =>
      expect(text()).toContain("Which Programs bring referred customers?"),
    );
    expect(text()).toContain("Spring referrals");
  });

  it("open a Program's performance link as the page with its filter", async () => {
    const router = await open("/ws_a/prj_acme/analytics/program-a/performance");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_a/prj_acme/analytics"),
    );
    expect(router.state.location.search).toEqual({ program: "program-a" });
  });

  it("tell that the Project has no Program", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/programs"] = () => [];
    await open("/ws_a/prj_acme/analytics");
    await waitFor(() =>
      expect(text()).toContain("Analytics starts with your first Program"),
    );
  });

  it("tell that analytics start with the first referral", async () => {
    core[periodPath] = () => ({ ...periodReport(), hasReferrals: false, hasRewards: false });
    await open("/ws_a/prj_acme/analytics");
    await waitFor(() =>
      expect(text()).toContain("Analytics starts with the first referral"),
    );
  });

  it("show the rewards of a Project with loyalty Programs only", async () => {
    // Loyalty Programs earn rewards without referrals.
    core[periodPath] = () => ({ ...periodReport(), hasReferrals: false });
    await open("/ws_a/prj_acme/analytics");
    await waitFor(() => expect(text()).toContain("Rewards earned"));
    expect(text()).not.toContain("Analytics starts with the first referral");
  });

  it("load the Programs again when the cached list is stale", async () => {
    // The page cached no Program 1 minute ago. Then another session, which
    // this page does not see, created one.
    queryClient.setQueryData(
      consoleQuery("ws_a", "program.getAll", {}, "prj_acme").queryKey,
      [],
      { updatedAt: Date.now() - 60 * 1000 },
    );
    await open("/ws_a/prj_acme/analytics");
    await waitFor(() => expect(text()).toContain("Return on rewards"));
    expect(text()).not.toContain("Analytics starts with your first Program");
  });

  it("show the not-found view for a Project of another Workspace", async () => {
    await open("/ws_a/beta/analytics");
    await waitFor(() =>
      expect(text()).toContain("This page could not be found."),
    );
  });
});

describe("Developers", () => {
  it("show the server-event status from the newest events", async () => {
    await open("/ws_a/prj_acme/developers");
    await waitFor(() => expect(text()).toContain("no errors in the 1 newest"));
    expect(text()).toContain("Server events");
    // The only event arrived more than 24 hours ago.
    expect(text()).toContain("Quiet");
    expect(text()).toContain("RefRef does not report Widget loads yet.");
  });

  it("list the events with the participant and the processing status", async () => {
    await open("/ws_a/prj_acme/developers?tab=events");
    await waitFor(() => expect(text()).toContain("source-event-a"));
    expect(
      document.body.querySelector(
        'a[href="/ws_a/prj_acme/participants/participant-b"]',
      ),
    ).not.toBeNull();
    expect(text()).toContain("Pending");
    expect(
      requests("GET /apps/v1/workspaces/ws_a/projects/prj_acme/events")[0]
        ?.query,
    ).toEqual({
      offset: "0",
    });
  });

  it("explain an expanded event's decision with its winning touch and referrer", async () => {
    core[
      "GET /apps/v1/workspaces/ws_a/projects/prj_acme/events/event-a/diagnosis"
    ] = () => ({
      evidence: "stored_event_and_accounting",
      event: {
        id: "event-a",
        type: "purchase",
        occurredAt: at,
        receivedAt: at,
        processingState: "complete",
        processingReason: null,
        attemptCount: 1,
        nextAttemptAt: at,
      },
      attribution: [
        {
          id: "attribution-a",
          outcome: "attributed",
          reason: "referral_code_on_fact",
          method: "last_touch",
          programId: "program-a",
          referralId: "referral-a",
          evaluatedAt: at,
          touch: { id: "touch-a", kind: "code", occurredAt: at },
          touchCounts: { candidate: 2, eligible: 1, selfExcluded: 1 },
        },
      ],
      evaluations: [
        {
          id: "evaluation-a",
          programId: "program-a",
          ruleId: "rule-a",
          termsVersionId: "terms-a",
          outcome: "no_reward",
          reason: "beneficiary_cap_reached",
        },
      ],
      evaluationsLimit: 100,
      limitations: [],
    });
    core[
      "GET /apps/v1/workspaces/ws_a/projects/prj_acme/referrals/referral-a"
    ] = () => referral;
    await open("/ws_a/prj_acme/developers?tab=events");
    await waitFor(() => expect(text()).toContain("source-event-a"));
    click(find<HTMLButtonElement>('button[aria-label="Expand row"]'));
    await waitFor(() =>
      expect(text()).toContain(
        "Credited to the referral code sent with the event.",
      ),
    );
    expect(text()).toContain("Referral code on the event");
    expect(text()).toContain("not earned: the reward limit was reached");
    await waitFor(() =>
      expect(
        document.body.querySelector(
          'a[href="/ws_a/prj_acme/participants/participant-a"]',
        ),
      ).not.toBeNull(),
    );
  });

  it("keeps loaded decisions on a page error and counts the last outcome exactly once", async () => {
    const route = `GET ${acmePath}/events/event-a/diagnosis`;
    const rows = Array.from({ length: 101 }, (_, index) => ({
      id: `decision-${200 - index}`,
      programId: program.id,
      ruleId: `rule-${index}`,
      termsVersionId: `version-${index}`,
      outcome: index === 100 ? "earned" : "no_reward",
      reason: index === 100 ? "qualified" : "terms_disabled",
    }));
    let fail = true;
    core[route] = (_, url) => {
      const cursor = url.searchParams.get("beforeId");
      if (cursor && fail) {
        fail = false;
        return json(409, { error: { code: "CONFLICT", message: "Page unavailable." } });
      }
      return {
        evidence: "stored_event_and_accounting",
        event,
        attribution: [],
        evaluations: cursor === "decision-101" ? rows.slice(100) : rows.slice(0, 100),
        evaluationsLimit: 100,
        limitations: [],
      };
    };
    await open("/ws_a/prj_acme/developers?tab=events");
    await waitFor(() => expect(text()).toContain("source-event-a"));
    click(find<HTMLButtonElement>('button[aria-label="Expand row"]'));
    await waitFor(() => expect(text()).toContain("100 loaded"));
    expect(requests(route)[0]?.query).toEqual({});
    click(button("Load more decisions"));
    await waitFor(() => expect(text()).toContain("Page unavailable."));
    expect(text()).toContain("100 not earned");
    click(button("Load more decisions"));
    await waitFor(() => expect(text()).toContain("1 earned"));
    expect(text()).toContain("100 not earned");
    expect(text()).toContain("101 loaded");
    expect(text()).not.toContain("Load more decisions");
    expect(requests(route).map(({ query }) => query)).toEqual([
      {},
      { beforeId: "decision-101" },
      { beforeId: "decision-101" },
    ]);
  });

  it("filter the loaded events by the status of the URL", async () => {
    await open("/ws_a/prj_acme/developers?tab=events&status=processed");
    await waitFor(() =>
      expect(text()).toContain("No event on this page matches."),
    );
    expect(text()).not.toContain("source-event-a");
  });

  it("mask the client secret until an owner reveals it", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/secrets"] = () => ({
      clientId: "client-a",
      clientSecret: "secret-a",
    });
    await open("/ws_a/prj_acme/developers?tab=secrets");
    await waitFor(() => expect(text()).toContain("client-a"));
    expect(text()).not.toContain("secret-a");
    click(find('button[aria-label="Reveal Client secret"]'));
    expect(text()).toContain("secret-a");
  });

  it("Сменить ключ: rotation masks the replacement and never redisplays a late read of the old secret", async () => {
    let secret = "secret-a";
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme/secrets"] = () => ({
      clientId: "client-a",
      clientSecret: secret,
    });
    core["POST /apps/v1/workspaces/ws_a/projects/prj_acme/secrets/rotate"] =
      () => {
        secret = "secret-b";
        return { clientId: "client-a", clientSecret: secret };
      };
    await open("/ws_a/prj_acme/developers?tab=secrets");
    await waitFor(() => expect(text()).toContain("client-a"));
    click(find('button[aria-label="Reveal Client secret"]'));
    expect(text()).toContain("secret-a");
    const late = Promise.withResolvers<unknown>();
    core[`GET ${acmePath}/secrets`] = () => late.promise;
    void queryClient.invalidateQueries({ queryKey: ["console", "ws_a", "projectSecrets.get"] });
    await waitFor(() => expect(requests(`GET ${acmePath}/secrets`)).toHaveLength(2));
    core[`GET ${acmePath}/secrets`] = () => ({ clientId: "client-a", clientSecret: secret });
    click(button("Rotate secret"));
    await waitFor(() => expect(text()).toContain("stops working at once"));
    expect(
      requests(
        "POST /apps/v1/workspaces/ws_a/projects/prj_acme/secrets/rotate",
      ),
    ).toEqual([]);
    const rotate = find('[role="alertdialog"] button', "Rotate secret");
    act(() => { rotate.click(); rotate.click(); });
    await waitFor(() =>
      expect(
        find<HTMLInputElement>('input[readonly][value="secret-b"]').value,
      ).toBe("secret-b"),
    );
    expect(requests(`POST ${acmePath}/secrets/rotate`)).toHaveLength(1);
    expect(text()).toContain("New client secret");
    click(button("Done"));
    await waitFor(() => expect(text()).not.toContain("New client secret"));
    await act(async () => { late.resolve({ clientId: "client-a", clientSecret: "secret-a" }); });
    await waitFor(() => expect(find('button[aria-label="Reveal Client secret"]')).toBeTruthy());
    expect(text()).not.toMatch(/secret-[ab]/);
    click(find('button[aria-label="Reveal Client secret"]'));
    expect(text()).toContain("secret-b");
    expect(text()).not.toContain("secret-a");
  });

  it("a refused credentials refresh immediately removes reveal and rotation controls", async () => {
    const path = `GET ${acmePath}/secrets`;
    core[path] = () => ({ clientId: "owner-id", clientSecret: "revoke-this-secret" });
    await open("/ws_a/prj_acme/settings/secrets");
    await waitFor(() => expect(text()).toContain("owner-id"));
    click(find('[aria-label="Reveal Client secret"]'));
    expect(text()).toContain("revoke-this-secret");
    core[path] = () => json(403, { error: { code: "FORBIDDEN", message: "Credentials refused" } });
    await act(async () => queryClient.invalidateQueries({ queryKey: ["console", "ws_a", "projectSecrets.get"] }));
    await waitFor(() => expect(text()).toContain("Credentials refused"));
    expect(text()).not.toContain("revoke-this-secret");
    expect(text()).not.toContain("Rotate secret");
  });

  it("a member retains event diagnostics without links to admin-only keys or secrets", async () => {
    member.role = "member";
    await open("/ws_a/prj_acme/developers");
    await waitFor(() => expect(text()).toContain("Is the integration working?"));
    expect(text()).toContain("Event log");
    expect(document.querySelector('a[href*="tab=secrets"], a[href*="tab=api-keys"]')).toBeNull();
  });

  it("do not request the Project secrets for a member", async () => {
    member.role = "member";
    await open("/ws_a/prj_acme/developers?tab=secrets");
    await waitFor(() =>
      expect(text()).toContain(
        "Only a Workspace owner or admin can view Project credentials",
      ),
    );
    expect(
      requests("GET /apps/v1/workspaces/ws_a/projects/prj_acme/secrets"),
    ).toEqual([]);
  });

  async function chooseKeyOption(id: string, label: string) {
    click(find(`#${id}`));
    await waitFor(() => expect(find("[role='option']", label)).toBeTruthy());
    click(find("[role='option']", label));
  }

  async function startPartnerKey(path: string, preset: string, admitted = true) {
    member.role = "admin";
    if (admitted) core[`GET ${acmePath}`] = () => ({ ...project, counterpartId: "prj_acme_sandbox", partnerPrograms: true });
    core[`GET ${acmePath}_sandbox`] = () => ({
      ...project, id: "prj_acme_sandbox", environment: "sandbox", liveProjectId: "prj_acme",
      counterpartId: "prj_acme", partnerPrograms: true,
    });
    await open(path);
    await waitFor(() => expect(text()).toContain("Production backend"));
    click(button("Create key"));
    await waitFor(() => expect(find("#name")).toBeTruthy());
    enter(find<HTMLInputElement>("#name"), "Merchant");
    await chooseKeyOption("permissions", preset);
    await waitFor(() => expect(find("option[value='prj_acme']")).toBeTruthy());
    expect(document.querySelector('[aria-label="All projects"]')).toBeNull();
    enter(field("projectId"), "prj_acme");
  }

  const createButton = () => find<HTMLButtonElement>('[role="dialog"] button', "Create key");
  const partnerProgram = {
    programId: "private", name: "Private checkout", mode: "frozen", status: "active",
    enabled: false, version: 1, startDate: null, endDate: null, referralCount: 0,
  };

  it("Ключи по средам: refuses classic issuance in a native-only environment even if the pair is admitted", async () => {
    await startPartnerKey("/ws_a/settings/api-keys", "Partner classic", false);
    await waitFor(() => expect(text()).toContain("Partner access is not enabled for this project"));
    expect(createButton().disabled).toBe(true);
    await chooseKeyOption("environment", "Sandbox");
    enter(field("projectId"), "prj_acme_sandbox");
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(text()).not.toContain("Partner access is not enabled for this project");
  });

  it("Ключи по средам: issues a classic key for one sandbox project from Workspace settings", async () => {
    await startPartnerKey("/ws_a/settings/api-keys", "Partner classic");
    await chooseKeyOption("environment", "Sandbox");
    expect(field("projectId").value).toBe("");
    expect(createButton().disabled).toBe(true);
    enter(field("projectId"), "prj_acme_sandbox");
    await chooseKeyOption("expiry", "Never");
    await waitFor(() => expect(createButton().disabled).toBe(false));
    authClient.$fetch.mockResolvedValueOnce({ key: "classic-only-once" });
    const issue = createButton();
    act(() => { issue.click(); issue.click(); });
    await waitFor(() => expect(text()).toContain("Save your API key"));
    expect(authClient.$fetch.mock.calls.filter(([, options]) => "method" in options && options.method === "POST")).toHaveLength(1);
    expect(authClient.$fetch).toHaveBeenCalledWith("/refref/api-keys", {
      method: "POST", throw: true, body: {
        organizationId: "ws_a", configId: "sandbox", name: "Merchant", preset: "partner",
        projectId: "prj_acme_sandbox", actions: ["classic"],
      },
    });
    expect(requests(`GET ${acmePath}_sandbox/partner/programs`)).toEqual([]);
    expect(find('[role="dialog"]').textContent).toContain("classic · Project prj_acme_sandbox");
    click(button("Done"));
    await waitFor(() => expect(document.querySelector('input[value="classic-only-once"]')).toBeNull());
  });

  it.each(["resolve", "purchase"])("Ключи по средам: issues a dedicated %s key for private frozen checkout", async action => {
    core[`GET ${acmePath}/partner/programs`] = () => [partnerProgram];
    await startPartnerKey("/ws_a/prj_acme/developers?tab=api-keys", "Partner program");
    await waitFor(() => expect(find("option[value='private']")).toBeTruthy());
    enter(field("programId"), "private");
    expect(createButton().disabled).toBe(true);
    expect(document.querySelector('[aria-label="landing:read"]')).toBeNull();
    click(find(`[aria-label="${action}"]`));
    await chooseKeyOption("expiry", "2 years");
    await waitFor(() => expect(createButton().disabled).toBe(false));
    authClient.$fetch.mockResolvedValueOnce({ key: "checkout-only-once" });
    click(createButton());
    await waitFor(() => expect(text()).toContain("Save your API key"));
    expect(authClient.$fetch).toHaveBeenCalledWith("/refref/api-keys", {
      method: "POST", throw: true, body: {
        organizationId: "ws_a", configId: "live", name: "Merchant", expiresIn: 63_072_000,
        preset: "partner", projectId: "prj_acme", programId: "private", actions: [action],
      },
    });
    expect(find('[role="dialog"]').textContent).toContain(`${action} · Project prj_acme · Program private`);
    expect(queryClient.getMutationCache().getAll().some(m => JSON.stringify(m.state).includes("checkout-only-once"))).toBe(false);
  });

  it("Ключи по средам: keeps landing, adjustment and offer actions separate when switching programs", async () => {
    core[`GET ${acmePath}/partner/programs`] = () => [
      { ...partnerProgram, programId: "public", enabled: true },
      { ...partnerProgram, programId: "offer", mode: "offer", enabled: true },
    ];
    await startPartnerKey("/ws_a/prj_acme/developers?tab=api-keys", "Partner program");
    await waitFor(() => expect(find("option[value='public']")).toBeTruthy());
    enter(field("programId"), "public");
    click(find('[aria-label="landing:read"]'));
    click(find('[aria-label="resolve"]'));
    expect(find('[aria-label="resolve"]').getAttribute("aria-checked")).toBe("false");
    enter(field("programId"), "offer");
    expect(createButton().disabled).toBe(true);
    expect(document.querySelector('[aria-label="resolve"]')).toBeNull();
    click(find('[aria-label="offer:resolve"]'));
    click(find('[aria-label="reserve"]'));
    click(find('[aria-label="adjust"]'));
    await waitFor(() => expect(createButton().disabled).toBe(false));
    authClient.$fetch.mockResolvedValueOnce({ key: "offer-only-once" });
    click(createButton());
    await waitFor(() => expect(text()).toContain("Save your API key"));
    expect(authClient.$fetch).toHaveBeenCalledWith("/refref/api-keys", {
      method: "POST", throw: true, body: {
        organizationId: "ws_a", configId: "live", name: "Merchant", expiresIn: 7_776_000,
        preset: "partner", projectId: "prj_acme", programId: "offer", actions: ["offer:resolve", "reserve"],
      },
    });
  });

  it("Ключи по средам: resets program actions on environment change and allows historical purchase, not resolve", async () => {
    core[`GET ${acmePath}/partner/programs`] = () => [partnerProgram];
    core[`GET ${acmePath}_sandbox/partner/programs`] = () => [
      { ...partnerProgram, programId: "past", status: "archived" },
    ];
    await startPartnerKey("/ws_a/prj_acme/developers?tab=api-keys", "Partner program");
    await waitFor(() => expect(find("option[value='private']")).toBeTruthy());
    enter(field("programId"), "private");
    click(find('[aria-label="resolve"]'));
    await chooseKeyOption("environment", "Sandbox");
    expect(createButton().disabled).toBe(true);
    enter(field("projectId"), "prj_acme_sandbox");
    await waitFor(() => expect(find("option[value='past']")).toBeTruthy());
    expect(document.querySelector("option[value='private']")).toBeNull();
    enter(field("programId"), "past");
    expect(document.querySelector('[aria-label="resolve"]')).toBeNull();
    expect(createButton().disabled).toBe(true);
    click(find('[aria-label="purchase"]'));
    await waitFor(() => expect(createButton().disabled).toBe(false));
    authClient.$fetch.mockResolvedValueOnce({ key: "historical-only-once" });
    click(createButton());
    await waitFor(() => expect(text()).toContain("Save your API key"));
    expect(authClient.$fetch).toHaveBeenCalledWith("/refref/api-keys", {
      method: "POST", throw: true, body: {
        organizationId: "ws_a", configId: "sandbox", name: "Merchant", expiresIn: 7_776_000,
        preset: "partner", projectId: "prj_acme_sandbox", programId: "past", actions: ["purchase"],
      },
    });
  });

  it.each([
    ["2 years", 63_072_000, 503],
    ["Never", undefined, 503],
    ["90 days", 7_776_000, 403],
    ["90 days", 7_776_000, 401],
  ] as const)("keeps a %s secret through a transient inventory error only (%s, HTTP %s)", async (label, expiresIn, status) => {
    await open("/ws_a/prj_acme/developers?tab=api-keys");
    await waitFor(() => expect(text()).toContain("Production backend"));
    click(button("Create key"));
    await waitFor(() => expect(find("#name")).toBeTruthy());
    enter(find<HTMLInputElement>("#name"), "Operations");
    const expiry = find<HTMLButtonElement>("#expiry");
    expect(expiry.textContent).toContain("90 days");
    if (label !== "90 days") await chooseKeyOption("expiry", label);
    authClient.$fetch.mockResolvedValueOnce({ key: "one-use-value" })
      .mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status }));
    click(createButton());
    await waitFor(() => expect(text()).toContain("Could not load API keys"));
    expect(authClient.$fetch).toHaveBeenCalledWith("/refref/api-keys", expect.objectContaining({
      method: "POST", body: {
        organizationId: "ws_a", name: "Operations", configId: "live", preset: "integration",
        ...(expiresIn && { expiresIn }),
      },
    }));
    const visible = () => [...document.querySelectorAll("input")].some(el => el.value === "one-use-value");
    expect(visible()).toBe(status === 503);
    expect(queryClient.getMutationCache().getAll().some(m => JSON.stringify(m.state).includes("one-use-value"))).toBe(false);
    if (status === 503) {
      click(button("Done"));
      await waitFor(() => expect(visible()).toBe(false));
      click(button("Retry"));
      await waitFor(() => expect(text()).toContain("Production backend"));
      click(button("Create key"));
      await waitFor(() => expect(find("#expiry").textContent).toContain("90 days"));
    }
  });
  it("list the Workspace API keys with their environment", async () => {
    await open("/ws_a/prj_acme/developers?tab=api-keys");
    await waitFor(() => expect(text()).toContain("Production backend"));
    expect(text()).toContain("Live");
    expect(text()).toContain("rr_live_ab");
    expect(text()).toContain("Live backend 50");
    click(button("Load more API keys"));
    await waitFor(() => expect(text()).toContain("Older service"));
    expect(text()).toContain("Sandbox");
    expect(text()).not.toContain("Load more API keys");
    click(find<HTMLButtonElement>('button[aria-label="Revoke Older service"]'));
    await waitFor(() => expect(text()).toContain("Revoke Older service?"));
    const revoke = button("Revoke key");
    act(() => { revoke.click(); revoke.click(); });
    await waitFor(() => expect(authClient.apiKey.delete).toHaveBeenCalledExactlyOnceWith({
      keyId: "key-b", configId: "sandbox", fetchOptions: { throw: true },
    }));
  });
});

describe("Global search", () => {
  it("Код без имени: sends a trimmed code privately and opens the partner result despite a native ID collision", async () => {
    member.role = "member";
    const path = `POST ${acmePath}/partner/search`;
    core[path] = () => ({
      participants: [{ id: "oldest", name: null, email: null, kind: "individual", externalId: "Customer 251" }],
      programs: [
        { id: "program-a", name: "Shared", source: "core" },
        { id: "program-a", name: "Shared", source: "partner" },
      ],
    });
    const router = await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Spring referrals"));
    click(find("[data-search-trigger]"));
    await waitFor(() => expect(find("input[cmdk-input]")).toBeTruthy());
    const input = find<HTMLInputElement>("input[cmdk-input]");
    enter(input, "  ");
    expect(requests(path)).toEqual([]);
    enter(input, "  secrets  ");
    await waitFor(() => expect(text()).toContain("Customer 251"));
    expect(requests(path)).toEqual([{ query: {}, body: { query: "secrets" } }]);
    const search = fetch.mock.calls.find(([url]) => urlOf(url).pathname.endsWith("/partner/search"));
    expect(new Headers(search?.[1]?.headers).get("X-RefRef-User")).toBe("user-a");
    expect(requests(`GET ${acmePath}/search`)).toEqual([]);
    expect(text()).not.toContain("Project Secrets");
    expect(find('[cmdk-item][data-value="core:program-a"]').textContent).toContain("Shared");
    click(find('[cmdk-item][data-value="partner:program-a"]'));
    await waitFor(() => expect(router.state.location.pathname).toBe("/ws_a/prj_acme/partners/program-a"));
    await waitFor(() => expect(find('a[href="/ws_a/prj_acme_sandbox/programs"]').textContent).toContain("Sandbox"));
  });

  it("finds participants, Programs, and settings pages, and opens one", async () => {
    const router = await open("/ws_a/prj_acme/programs");
    await waitFor(() => expect(text()).toContain("Spring referrals"));
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true }),
      );
    });
    // The dialog loads on the first open.
    const selector =
      'input[placeholder="Search participants, programs, and settings..."]';
    await waitFor(() =>
      expect(document.body.querySelector(selector)).not.toBeNull(),
    );
    const input = find<HTMLInputElement>(selector);
    enter(input, "secrets");
    await waitFor(() => expect(text()).toContain("Project Secrets"));
    expect(text()).toContain("Grace");
    expect(text()).toContain("individual · ID: participant-a");
    expect(
      requests(`POST ${acmePath}/partner/search`),
    ).toEqual([{ query: {}, body: { query: "secrets" } }]);
    click(find('[cmdk-item=""]', "Project Secrets"));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/ws_a/prj_acme/settings/secrets",
      ),
    );
  });
});

/** A `listMembers` call of the members card for one Workspace. */
const membersOf = (organizationId: string) =>
  expect.objectContaining({
    query: expect.objectContaining({ organizationId }) as unknown,
  }) as unknown;

describe("Workspace in the URL", () => {
  it("opens the default Project of the last-used Workspace from the root", async () => {
    const router = await open("/");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_a/prj_acme/home"),
    );
    expect(requests("GET /apps/v1/workspaces/ws_a/projects")).not.toEqual([]);
  });

  it("shows the not-found view for an unknown Workspace slug, and sends no Console request", async () => {
    await open("/zeta/acme/home");
    await waitFor(() =>
      expect(text()).toContain("This page could not be found."),
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(authClient.organization.setActive).not.toHaveBeenCalled();
  });

  it("shows the not-found view for a Project that core does not find in the Workspace of the URL", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects/gone"] = () =>
      json(404, {
        error: { code: "NOT_FOUND", message: "Project not found." },
      });
    await open("/ws_a/gone/home");
    await waitFor(() =>
      expect(text()).toContain("This page could not be found."),
    );
    expect(requests("GET /apps/v1/workspaces/ws_a/projects/gone")).toEqual([
      { query: {}, body: undefined },
    ]);
  });

  it("manages the members of the Workspace of the URL, not the session's active one", async () => {
    // The session's last-used Workspace is Alpha (another tab may have set
    // it); the page names Bravo, so the cards must read and change Bravo.
    await open("/ws_b/settings/members");
    await waitFor(() =>
      expect(authClient.organization.listMembers).toHaveBeenCalledWith(
        membersOf("ws_b"),
      ),
    );
    expect(authClient.organization.listMembers).not.toHaveBeenCalledWith(
      membersOf("ws_a"),
    );
    expect(requests("GET /apps/v1/workspaces/ws_b/team")).toEqual([{ query: { limit: "1" }, body: undefined }]);
    expect(requests("GET /apps/v1/workspaces/ws_a/team")).toEqual([]);
  });

  it("shows who invited each person and limits resend, cancel and selection to live invitations", async () => {
    const past = new Date("2000-01-02T00:00:00Z");
    const future = new Date("2100-01-02T00:00:00Z");
    listWorkspaceInvitations.mockResolvedValueOnce(["live", "expired", "canceled"].map(id => ({
      id, organizationId: "ws_a", role: "member", email: `${id}@example.test`,
      invitedBy: "Ada", inviterId: "user-a", createdAt: new Date("2000-01-01T00:00:00Z"),
      status: id === "canceled" ? "canceled" : "pending", expiresAt: id === "live" ? future : past,
    })));
    await open("/ws_a/settings/members");
    const row = (id: string) => find("span", `${id}@example.test`).closest("tr")!;
    await waitFor(() => expect(row("live").textContent).toContain("Invited by Ada"));
    expect(row("live").querySelector("time")?.dateTime).toBe(future.toISOString());
    expect(row("live").querySelector('[aria-label="Resend invitation"]')).not.toBeNull();
    expect(row("live").querySelector('[aria-label="Cancel invitation"]')).not.toBeNull();
    for (const status of ["Expired", "Canceled"]) {
      const history = row(status.toLowerCase());
      expect(history.textContent).toContain(status);
      expect(history.querySelector('[aria-label="Resend invitation"],[aria-label="Cancel invitation"]')).toBeNull();
      expect(history.querySelector('[role="checkbox"]')?.getAttribute("aria-disabled")).toBe("true");
    }
  });

  it("expires an invitation in the open table without refetching or leaving a resend action", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      listWorkspaceInvitations.mockResolvedValueOnce([{
        id: "soon", role: "member", organizationId: "ws_a", email: "soon@example.test", inviterId: "user-a",
        invitedBy: "Ada", createdAt: new Date(), status: "pending", expiresAt: new Date(Date.now() + 60_000),
      }]);
      await open("/ws_a/settings/members");
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      const row = () => find("span", "soon@example.test").closest("tr")!;
      expect(row().querySelector('[aria-label="Resend invitation"]')).not.toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(row().textContent).toContain("Expired");
      expect(row().querySelector('[aria-label="Resend invitation"],[aria-label="Cancel invitation"]')).toBeNull();
      expect(row().querySelector('[role="checkbox"]')?.getAttribute("aria-disabled")).toBe("true");
      expect(listWorkspaceInvitations).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["owner", "admin"])("offers only roles the %s can grant when inviting", async role => {
    member.role = role;
    await open("/ws_a/settings/members");
    await waitFor(() => expect(button("Invite member").disabled).toBe(false));
    click(button("Invite member"));
    await waitFor(() => expect(find("#invite-member-role").textContent).toContain("Member"));
    click(find("#invite-member-role"));
    await waitFor(() => expect(find('[role="option"]', "Admin")).toBeTruthy());
    const options = [...document.querySelectorAll('[role="option"]')].map(option => option.textContent);
    expect(options.includes("Owner")).toBe(role === "owner");
  });

  it("reports a refused continuation without exposing the partial directory", async () => {
    member.denyContinuation = true;
    await open("/ws_b/settings/members");
    await waitFor(() => expect(text()).toContain("Team access lost."));
    expect(text()).not.toContain("Bravo 1");
    expect(text()).not.toContain("Change role");
  });

  it("finds and promotes the 101st member without mixing Workspaces or retaining old permissions", async () => {
    const rolePath = "POST /apps/v1/workspaces/ws_b/team/role";
    core[rolePath] = () => {
      member.tailRole = "admin";
      return { memberId: "member-b100" };
    };
    const router = await open("/ws_b/settings/members");
    await waitFor(() => expect(text()).toContain("Bravo 1"));
    expect(find<HTMLButtonElement>('tr button[aria-label="Leave Workspace"]').disabled).toBe(true);
    click(find('button[aria-label="Last page"]'));
    await waitFor(() => expect(text()).toContain("Lin Chen"));
    enter(find<HTMLInputElement>('input[type="search"]'), "Lin Chen");
    await waitFor(() => expect(text()).toContain("1–1 of 1"));
    expect(find("tbody").textContent).toContain("Lin Chen");
    enter(find<HTMLInputElement>('input[type="search"]'), "B100@EXAMPLE.TEST");
    await waitFor(() => expect(text()).toContain("1–1 of 1"));
    expect(find("tbody").textContent).toContain("Lin Chen");
    expect(text()).toContain("101 members · 1 owners · 0 admins");
    click(button("Change role"));
    click(find("#member-member-b100-role-admin"));
    click(button("Save"));
    await waitFor(() => expect(text()).toContain("101 members · 1 owners · 1 admins"));
    expect(requests(rolePath)).toEqual([{ body: { memberId: "member-b100", role: "admin" }, query: {} }]);
    await waitFor(() => expect(find("tbody").textContent).toContain("Admin"));
    enter(find<HTMLInputElement>('input[type="search"]'), "");
    member.role = "member";
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["console", "ws_b", "workspace.team"] }); });
    await waitFor(() => {
      expect(text()).toContain("Bravo 1");
      expect(text()).not.toContain("Change role");
    });
    member.role = "owner";
    await act(async () => { await router.navigate({ to: "/$workspaceId/settings/members", params: { workspaceId: "ws_a" } }); });
    await waitFor(() => {
      expect(text()).toContain("1 members · 1 owners · 0 admins");
      expect(find("tbody").textContent).toContain("Ada");
      expect(text()).toContain("Change role");
    });
    expect(text()).not.toContain("Bravo 1");
    expect(text()).not.toContain("Lin Chen");
  });

  it("shows the Workspace members page under the Workspace URL", async () => {
    await open("/ws_a/settings/members");
    await waitFor(() =>
      expect(text()).toContain("Manage workspace members and invitations"),
    );
    expect(find("a", "Team").getAttribute("href")).toBe(
      "/ws_a/settings/members",
    );
    // The title renders before the independent admin role query resolves.
    await waitFor(() =>
      expect(find("a", "API").getAttribute("href")).toBe("/ws_a/settings/api-keys"),
    );
    expect(find("a", "Back to app").getAttribute("href")).toBe("/ws_a");
    await waitFor(() =>
      expect(authClient.organization.listMembers).toHaveBeenCalledWith(
        membersOf("ws_a"),
      ),
    );
  });

  it.each(["true", "false"])("sourceOffer: direct Console link (flag %s)", async flag => {
    const previous = import.meta.env.VITE_REFREF_SOURCE_OFFER;
    try {
      vi.stubEnv("VITE_REFREF_SOURCE_OFFER", flag);
      await open("/ws_a/prj_acme/home");
      await waitFor(() => expect(text()).toContain("Ada"));
      if (flag === "true") {
        expect(find("a", "Corresponding source").getAttribute("href")).toBe("/source/");
      } else {
        expect(text()).not.toContain("Corresponding source");
      }
    } finally { vi.stubEnv("VITE_REFREF_SOURCE_OFFER", previous); }
  });
  it.each([false, true])("Help keeps navigation opt-in (configured: %s)", async enabled => {
    const { docsOrigin, communityURL } = config;
    try {
      config.docsOrigin = enabled ? "https://docs.merchant.test" : undefined;
      config.communityURL = enabled ? "https://people.merchant.test/referrals" : undefined;
      await open("/ws_a/prj_acme/home");
      await waitFor(() => expect(text()).toContain("Ada"));
      if (!enabled) {
        expect(text()).not.toContain("Community");
        click(find<HTMLButtonElement>("button", "Help"));
        await waitFor(() => expect(text()).toContain("Getting started"));
        expect(text()).toContain("Keep API keys on your server");
        return;
      }
      for (const [label, href] of [["Help", `${config.docsOrigin}/docs/platform`], ["Community", config.communityURL!]] as const) {
        const link = find<HTMLAnchorElement>("a", label);
        expect(link.href).toBe(href);
        expect(link.rel).toBe("noopener noreferrer");
        expect(link.target).toBe("_blank");
      }
    } finally {
      Object.assign(config, { docsOrigin, communityURL });
    }
  });
  it("puts the search at the top of the sidebar, and Settings in Setup", async () => {
    await open("/ws_a/prj_acme/home");
    await waitFor(() => expect(text()).toContain("Ada"));
    const search = document.body.querySelector(
      '[data-sidebar="sidebar"] [data-search-trigger]',
    );
    expect(search?.textContent).toContain("Search");
    expect(text()).not.toContain("Payouts");
    expect(find("a", "Settings").getAttribute("href")).toBe(
      "/ws_a/prj_acme/settings/general",
    );
  });

  it("opens both settings entries from the avatar menu, links each Workspace of its switcher to its URL, and marks the Workspace of the URL", async () => {
    await open("/ws_a/prj_acme/home");
    await waitFor(() => expect(text()).toContain("Ada"));
    // With two Workspaces, the trigger shows the initials, the name, and the
    // Workspace of the URL.
    click(find<HTMLButtonElement>("button", "AAdaAlpha"));
    await waitFor(() => expect(text()).toContain("Account settings"));
    expect(find("a", "Account settings").getAttribute("href")).toBe(
      "/settings/account/profile",
    );
    expect(find("a", "Workspace settings").getAttribute("href")).toBe(
      "/ws_a/settings/general",
    );
    // An owner can invite from the menu.
    await waitFor(() =>
      expect(find("a", "Invite members").getAttribute("href")).toBe(
        "/ws_a/settings/members",
      ),
    );
    click(find('[aria-label="Switch Workspace, current: Alpha"]'));
    await waitFor(() => expect(text()).toContain("Bravo"));
    expect(find("a", "AAlpha").getAttribute("href")).toBe("/ws_a");
    expect(find("a", "BBravo").getAttribute("href")).toBe("/ws_b");
    expect(find("a", "AAlpha").querySelector("svg")).not.toBeNull();
    expect(find("a", "BBravo").querySelector("svg")).toBeNull();
  });

  it("makes the Workspace of the URL the last-used one when it is another", async () => {
    core["GET /apps/v1/workspaces/ws_b/projects"] = () => [];
    const router = await open("/ws_b");
    // A Workspace without a Project opens its Projects page.
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_b/projects"),
    );
    expect(authClient.organization.setActive).toHaveBeenCalledExactlyOnceWith({
      organizationId: "ws_b",
    });
  });

  it("keeps Sandbox when switching to another Project pair", async () => {
    core["GET /apps/v1/workspaces/ws_a/projects"] = () => [
      { ...project, sandbox: { id: "prj_acme_sandbox", slug: "acme-sandbox" } },
      { ...project, id: "prj_other", name: "Other shop", slug: "other",
        sandbox: { id: "prj_other_sandbox", slug: "other-sandbox" } },
    ];
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme_sandbox"] = () => ({
      ...project, id: "prj_acme_sandbox", slug: "acme-sandbox", environment: "sandbox",
      liveProjectId: project.id, counterpartId: project.id,
    });
    core["GET /apps/v1/workspaces/ws_a/projects/prj_acme_sandbox/participants"] = () => [];
    await open("/ws_a/prj_acme_sandbox/participants");
    const toggle = '[aria-label="Project: Acme. Switch Project"]';
    await waitFor(() => expect(find(toggle)).toBeDefined());
    click(find(toggle));
    await waitFor(() => expect(find("a", "Other shop").getAttribute("href"))
      .toBe("/ws_a/prj_other_sandbox/participants"));
  });
  it("keeps the Workspace in the Live and Sandbox links, on the same section", async () => {
    await open("/ws_a/prj_acme/referrals");
    await waitFor(() =>
      expect(find('[aria-label="Environment"] a', "Sandbox")).toBeDefined(),
    );
    expect(
      find('[aria-label="Environment"] a', "Sandbox").getAttribute("href"),
    ).toBe("/ws_a/prj_acme_sandbox/referrals");
    expect(
      find('[aria-label="Environment"] a', "Live").getAttribute("href"),
    ).toBe("/ws_a/prj_acme/referrals");
  });

  it("does not set the last-used Workspace active again", async () => {
    await open("/ws_a/prj_acme/home");
    await waitFor(() =>
      expect(
        requests("GET /apps/v1/workspaces/ws_a/projects/prj_acme"),
      ).not.toEqual([]),
    );
    expect(authClient.organization.setActive).not.toHaveBeenCalled();
  });
});

it.each([true, false])("persists native showBadge=%s on a design write and a fresh read", async showBadge => {
  const path = `${acmePath}/programs/program-a`;
  let current = { ...program, config: { ...program.config, widgetConfig: { ...widgetConfig, showBadge: !showBadge } } };
  core[`GET ${path}`] = () => current;
  core[`PUT ${path}/config`] = body => {
    current = { ...current, ...(body as Pick<typeof current, "config">) };
    return current;
  };
  await open("/ws_a/prj_acme/programs/program-a?tab=widget");
  await waitFor(() => expect(badgeSwitch().getAttribute("aria-checked")).toBe(String(!showBadge)));
  click(badgeSwitch());
  click(button("Save design changes"));
  await waitFor(() => expect(requests(`GET ${path}`)).toHaveLength(2));
  expect(requests(`PUT ${path}/config`).map(r => r.body)).toEqual([
    { config: { ...program.config, widgetConfig: { ...widgetConfig, showBadge } } },
  ]);
  expect(badgeSwitch().getAttribute("aria-checked")).toBe(String(showBadge));
});

it("copies the revealed project secret only with permission and reports a denied clipboard write", async () => {
  const clipboard: string[] = [];
  let allowed = false;
  core[`GET ${acmePath}/secrets`] = () => ({ clientId: "public-a", clientSecret: "private-a" });
  await open("/ws_a/prj_acme/developers?tab=secrets");
  await waitFor(() => expect(text()).toContain("public-a"));
  const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    async writeText(value: string) {
      if (!allowed) throw new DOMException("Denied", "NotAllowedError");
      clipboard.push(value);
    },
  } });
  try {
    click(find('[aria-label="Reveal Client secret"]'));
    expect(text()).toContain("private-a");
    const copy = find('[aria-label="Copy Client secret"]');
    click(copy);
    await waitFor(() => expect(text()).toContain("Client secret was not copied"));
    expect(clipboard).toEqual([]);
    expect(copy.textContent).toBe("Copy");
    allowed = true;
    click(copy);
    await waitFor(() => expect(copy.textContent).toBe("Copied"));
    expect(clipboard).toEqual(["private-a"]);
  } finally {
    if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("opens the sole code-only customer match on Enter without leaking the search", async () => {
  const path = `POST ${acmePath}/partner/search`;
  core[path] = () => ({ participants: [{ id: "participant-a", name: null, email: null,
    kind: "individual", externalId: "Customer 251" }], programs: [] });
  const router = await open("/ws_a/prj_acme/programs");
  await waitFor(() => expect(text()).toContain("Spring referrals"));
  click(find("[data-search-trigger]"));
  await waitFor(() => expect(find("input[cmdk-input]")).toBeTruthy());
  const input = find<HTMLInputElement>("input[cmdk-input]");
  enter(input, " BlueSEARCH2 ");
  await waitFor(() => expect(document.querySelectorAll('[cmdk-item][aria-selected="true"]')).toHaveLength(1));
  expect(find('[cmdk-item][aria-selected="true"]').textContent).toContain("Customer 251");
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await waitFor(() => expect(router.state.location.pathname).toBe("/ws_a/prj_acme/participants/participant-a"));
  expect(router.state.location.href).not.toContain("BlueSEARCH2");
  expect(requests(path)).toEqual([{ body: { query: "BlueSEARCH2" }, query: {} }]);
});

it.each([
  ["participants?directory=native", "POST", "customers/directory", "email", "Email", "ada@example.test"],
  ["developers?tab=events&directory=partner", "POST", "partner/activity", "status", "Status", "failed"],
  ["rewards?directory=partner", "GET", "partner/rewards", "status", "Status", "approved"],
] as const)("mountedFilters: %s keeps hidden filters and removes only the focused criterion", async (
  route, method, operation, key, label, value,
) => {
  const path = `${method} ${acmePath}/${operation}`;
  core[path] = () => ({ total: 0, rows: [], definitions: [] });
  const router = await open(`/ws_a/prj_acme/${route}`);
  await waitFor(() => expect(button("Apply filters")).toBeTruthy());
  enter(field(key), value);
  click(button("Apply filters"));
  const remove = `[aria-label="Remove filter: ${label}"]`;
  await waitFor(() => expect(find(remove).textContent).toContain(value));
  const location = router.state.location.href;
  expect(location.includes(value)).toBe(key === "status");
  const latest = () => method === "GET" ? requests(path).at(-1)?.query : requests(path).at(-1)?.body;
  await waitFor(() => expect(latest()).toMatchObject({ [key]: value }));
  click(find("summary", "Columns"));
  const column = find<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`);
  click(column);
  expect(field(key).closest("[hidden]")).not.toBeNull();
  expect(find(remove).textContent).toContain(value);
  expect(router.state.location.href).toBe(location);
  click(column);
  expect(field(key).closest("[hidden]")).toBeNull();
  expect(field(key).value).toBe(value);
  act(() => { field(key).focus(); field(key).dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })); });
  expect(router.state.location.href).toBe(location);
  const chip = find(remove);
  act(() => { chip.focus(); chip.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })); });
  await waitFor(() => expect(document.querySelector(remove)).toBeNull());
  expect(document.activeElement).toBe(button("Apply filters"));
  expect(field(key).value).toBe("");
  expect(router.state.location.href).not.toContain(value);
});

it("mountedFilters: changes server order, hides cells, resets pages and drops private criteria on role loss", async () => {
  const path = `POST ${acmePath}/customers/directory`;
  core[path] = body => {
    const { page, direction, email } = body as { page: number; direction: string; email?: string };
    const ids = email ? [250, 251] : page === 26 ? [251] : [1, 2];
    const rows = ids.map(id => ({ ...listed(id), email: `member${id}@example.test` }));
    return { total: email ? 2 : 251, rows: direction === "asc" ? rows : rows.reverse() };
  };
  const router = await open("/ws_a/prj_acme/participants?directory=native");
  await waitFor(() => expect(button("Last").disabled).toBe(false));
  click(button("Last"));
  await waitFor(() => expect(text()).toContain("member251@example.test"));
  click(button("First"));
  await waitFor(() => expect(text()).toContain("member1@example.test"));
  enter(find<HTMLSelectElement>('select[aria-label="Sort by"]'), "email");
  await waitFor(() => expect(requests(path).at(-1)?.body).toMatchObject({ sort: "email", page: 1 }));
  click(button("Descending"));
  await waitFor(() => expect(requests(path).at(-1)?.body).toMatchObject({ direction: "asc" }));
  await waitFor(() => expect(find("tbody tr").textContent).toContain("member1@example.test"));
  click(button("Last"));
  await waitFor(() => expect(requests(path).at(-1)?.body).toMatchObject({ sort: "email", direction: "asc", page: 26 }));
  enter(field("email"), "member25");
  click(button("Apply filters"));
  await waitFor(() => expect(requests(path).at(-1)?.body).toMatchObject({ page: 1, email: "member25" }));
  await waitFor(() => expect(find("tbody tr").textContent).toContain("member250@example.test"));
  expect(text()).toContain("member251@example.test");
  click(find("summary", "Columns"));
  const toggle = find<HTMLInputElement>('input[aria-label="Email"]');
  click(toggle);
  expect(find("tbody").textContent).not.toContain("@example.test");
  click(toggle);
  expect(find("tbody").textContent).toContain("member250@example.test");
  click(button("Reset sort"));
  await waitFor(() => expect(requests(path).at(-1)?.body).toMatchObject({ page: 1, sort: "createdAt", direction: "desc", email: "member25" }));
  expect(router.state.location.href).not.toContain("member25");
  member.role = "member";
  await act(async () => { queryClient.setQueryData(["workspace-role", "ws_a"], { role: "member" }); });
  await waitFor(() => expect(field("email").value).toBe(""));
  expect(document.querySelector('[aria-label="Remove filter: Email"]')).toBeNull();
  await waitFor(() => expect(requests(path).at(-1)?.body).not.toHaveProperty("email"));
});

it("mountedFilters: a refused directory clears private criteria and does not replay them on retry", async () => {
  const path = `POST ${acmePath}/customers/directory`;
  const hasEmail = (body: unknown) => body && typeof body === "object" && "email" in body;
  core[path] = body => hasEmail(body)
    ? json(403, { error: { code: "FORBIDDEN", message: "Directory access lost" } })
    : { rows: [listed(1)], total: 1 };
  const router = await open("/ws_a/prj_acme/participants?directory=native");
  await waitFor(() => expect(text()).toContain("ext-participant-1"));
  enter(field("email"), "private@example.test");
  click(button("Apply filters"));
  await waitFor(() => expect(document.querySelector('input[name="email"]')).toBeNull());
  expect(text()).not.toContain("ext-participant-1");
  expect(text()).not.toContain("private@example.test");
  expect(router.state.location.href).not.toContain("private");
  click(button("Retry"));
  await waitFor(() => expect(text()).toContain("ext-participant-1"));
  expect(field("email").value).toBe("");
  expect(requests(path).filter(request => hasEmail(request.body))).toHaveLength(1);
});

it.each(["member", "owner"])("keeps the portal public but limits the project payout queue to its administrator (%s)", async role => {
  member.role = role;
  core[`GET ${acmePath}`] = () => ({ ...project, counterpartId: "prj_acme_sandbox", partnerPrograms: true });
  const queue = `GET ${acmePath}/partner/payouts`;
  core[queue] = () => ({ items: [], nextCursor: null });
  core[`GET ${acmePath}/partner/catalog`] = () => [];
  const router = await open("/ws_a/prj_acme/programs");
  await waitFor(() => expect(text()).toContain("Spring referrals"));
  expect(find('a[href="/participant-portal"]').textContent).toContain("Partner portal");
  const href = "/ws_a/prj_acme/payouts";
  const selector = `a[href="${href}"]`;
  if (role === "member") {
    expect(document.querySelector(selector)).toBeNull();
    await act(async () => { await router.navigate({ href }); });
    await waitFor(() => expect(text()).toContain("A workspace owner or administrator is required."));
    expect(requests(queue)).toEqual([]);
  } else {
    await waitFor(() => expect(find(selector).textContent).toContain("Payouts"));
    click(find(selector));
    await waitFor(() => expect(text()).toContain("No matching requests."));
    expect(router.state.location.pathname).toBe(href);
    expect(requests(queue)).toEqual([{ body: undefined, query: {} }]);
  }
});

it("keeps the partner program when requesting an inclusive custom period and replacing an empty chart with an error", async () => {
  const path = `GET ${acmePath}/partner/performance`;
  core[path] = () => ({ participants: 0, referrals: 0, participantTrend: 0, referralTrend: 0, top: [], series: [] });
  const router = await open("/ws_a/prj_acme/analytics?source=partner&partnerProgramId=program-a");
  await waitFor(() => expect(text()).toContain("No referrals in this period"));
  core[path] = () => json(400, { error: { code: "INVALID_REQUEST", message: "Report unavailable" } });
  enter(field("reportRange"), "custom");
  enter(field("startDate"), "2024-02-28");
  enter(field("endDate"), "2024-02-29");
  submit(button("Apply dates"));
  await waitFor(() => expect(text()).toContain("Report unavailable"));
  expect(text()).not.toContain("No referrals in this period");
  expect(router.state.location.search).toMatchObject({ partnerProgramId: "program-a", source: "partner" });
  expect(requests(path).at(-1)?.query).toEqual({ programId: "program-a", startDate: "2024-02-28", endDate: "2024-02-29" });
});

it("mountedFilters: Backspace removes a hidden column criterion, retaining the rest and focus when storage is blocked", async () => {
  const path = `POST ${acmePath}/partner/activity`;
  core[path] = () => ({ total: 0, rows: [], definitions: [] });
  const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Blocked", "SecurityError");
  });
  try {
    const router = await open("/ws_a/prj_acme/developers?tab=events&directory=partner");
    await waitFor(() => expect(button("Apply filters")).toBeTruthy());
    enter(field("status"), "failed");
    enter(field("eventType"), "signup");
    click(button("Apply filters"));
    await waitFor(() => expect(requests(path).at(-1)?.body).toMatchObject({ status: "failed", eventType: "signup" }));
    click(find("summary", "Columns"));
    click(find('input[aria-label="Status"]'));
    expect(field("status").closest("[hidden]")).not.toBeNull();
    const chip = find('[aria-label="Remove filter: Status"]');
    act(() => { chip.focus(); chip.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true })); });
    await waitFor(() => expect(router.state.location.search).toMatchObject({ filters: { eventType: "signup" } }));
    await waitFor(() => expect(requests(path).at(-1)?.body).not.toHaveProperty("status"));
    expect(requests(path).at(-1)?.body).toMatchObject({ eventType: "signup" });
    expect(document.activeElement).toBe(button("Apply filters"));
    expect(router.state.location.href).not.toContain("failed");
    click(button("Reset columns"));
    expect(field("status").closest("[hidden]")).toBeNull();
    expect(field("status").value).toBe("");
  } finally {
    blocked.mockRestore();
  }
});

it("merchantIdentity: global search distinguishes namesakes by email without putting it in the URL", async () => {
  core[`POST ${acmePath}/partner/search`] = () => ({
    participants: ["one", "two"].map(id => ({ id, kind: "individual", externalId: `ext-${id}`, name: "Sam", email: `${id}@example.test` })),
    programs: [],
  });
  const router = await open("/ws_a/prj_acme/programs");
  await waitFor(() => expect(text()).toContain("Spring referrals"));
  click(find("[data-search-trigger]"));
  await waitFor(() => expect(find("input[cmdk-input]")).toBeTruthy());
  enter(find<HTMLInputElement>("input[cmdk-input]"), "Sam");
  await waitFor(() => expect(find('[cmdk-item][data-value="participant:two"]').textContent).toContain("two@example.test"));
  expect(find('[cmdk-item][data-value="participant:one"]').textContent).toContain("one@example.test");
  expect(router.state.location.href).not.toContain("example.test");
});

it("merchantIdentity: select another partner report by name and see both the leader's name and email", async () => {
  const path = `GET ${acmePath}/partner/performance`;
  core[`GET ${acmePath}`] = () => ({ ...project, counterpartId: "prj_acme_sandbox", partnerPrograms: true });
  core[`GET ${acmePath}/partner/catalog`] = () => [
    { id: "program-a", name: "Campaign A", templateId: "single-sided", mode: "frozen", status: "active", referrals: 1 },
    { id: "program-b", name: "Campaign B", templateId: "double-sided", mode: "offer", status: "archived", referrals: 1 },
  ];
  core[path] = (_, url) => {
    const id = url.searchParams.get("programId");
    return { participants: 2, referrals: 1, participantTrend: 0, referralTrend: 0, series: [],
      top: [{ id, name: "Sam", email: `${id}@example.test`, referralCount: 1 }] };
  };
  const router = await open("/ws_a/prj_acme/analytics?source=partner&partnerProgramId=program-a");
  await waitFor(() => expect(field("reportProgram").textContent).toContain("Campaign B"));
  expect(field("reportProgram").value).toBe("program-a");
  enter(field("reportProgram"), "program-b");
  await waitFor(() => expect(text()).toContain("program-b@example.test"));
  expect(text()).toContain("Sam");
  expect(text()).not.toContain("program-a@example.test");
  expect(router.state.location.search).toMatchObject({ source: "partner", partnerProgramId: "program-b" });
  expect(requests(path).at(-1)?.query).toEqual({ programId: "program-b", days: "30" });
  expect(requests(periodPath)).toEqual([]);
});

it("merchantIdentity: preserve the recorded order code and recipient identifiers from activity through reward", async () => {
  const person = { participantId: "participant-a", participantName: "Sam", participantEmail: "sam@example.test",
    participantExternalId: "ext-sam", programId: "program-a", programName: "Beta", eventType: "purchase" };
  const event = { ...record("paid-1"), ...person, referralId: null, definitionId: "purchase", eventName: "Purchase",
    status: "processed", mode: "frozen", transport: "api", source: "api", profile: "partner", outcome: "processed",
    schemaVersion: 2, orderId: "order-1", orderAmount: null, orderAmountMinor: "3500", currency: "USD", occurredAt: at,
    codeValue: "SNAPSHOT42" };
  const reward = { ...record("cash-1"), ...person, eventId: event.id, ruleId: "cash", ruleName: "Cash reward",
    rewardType: "cash", status: "approved", payoutManaged: true, legacyDelivery: false, disbursedAt: null,
    amountMinor: "350", adjustedMinor: "0", netMinor: "350", currency: "USD" };
  core[`POST ${acmePath}/partner/activity`] = () => ({ rows: [event], total: 1, definitions: [] });
  core[`GET ${acmePath}/partner/activity/paid-1`] = () => ({ ...event, history: [], rewardIds: [reward.id] });
  core[`GET ${acmePath}/partner/rewards`] = () => ({ rows: [reward], total: 1 });
  core[`GET ${acmePath}/partner/rewards/cash-1`] = () => reward;
  await open("/ws_a/prj_acme/developers?tab=events&directory=partner");
  await waitFor(() => expect(find("tbody").textContent).toContain("SNAPSHOT42"));
  expect(find("tbody").textContent).toContain("sam@example.test");
  click(button("Purchase"));
  await waitFor(() => expect(find("a", "cash-1")).toBeTruthy());
  expect(text()?.match(/SNAPSHOT42/g)).toHaveLength(2);
  click(find("a", "cash-1"));
  await waitFor(() => expect(find("tbody").textContent).toContain("Cash reward"));
  expect(find("tbody").textContent).toContain("sam@example.test");
  expect(find("tbody").textContent).toContain("ext-sam");
});

it("discards an unknown invitation status on restore without hiding live invitations", async () => {
  const url = location.href;
  try {
    history.replaceState(null, "", "?organizationInvitations.filter.status=unknown&other=keep");
    listWorkspaceInvitations.mockResolvedValueOnce([{
      id: "live", organizationId: "ws_a", role: "member", email: "live@example.test", inviterId: "user-a",
      createdAt: new Date(), status: "pending", expiresAt: new Date("2100-01-02T00:00:00Z"),
    }]);
    await open("/ws_a/settings/members");
    await waitFor(() => expect(find("span", "live@example.test")).toBeTruthy());
    expect(location.search).toBe("?other=keep");
  } finally {
    history.replaceState(null, "", url);
  }
});

it("can toggle the imported Double's template rule even when its cash form is reconstructed", async () => {
  const programId = "program-a", id = "cash";
  const toggle = `POST ${acmePath}/partner/rules/${id}/toggle`;
  let active = true;
  core[`GET ${acmePath}/partner/programs/${programId}`] = () => ({
    programId, name: "Imported", mode: "classic", templateId: "double-sided", version: 1, revision: active ? 2 : 3,
    status: "active", serverTracking: false, rulesEditable: true, currency: "USD", basis: null, period: { startDate: null, endDate: null },
    termsFingerprint: "a".repeat(64), reviewFingerprint: "b".repeat(64), widgetConfig: null, brandConfig: null,
    rewardConfig: active ? { referrer: { type: "cash", currency: "USD", valueType: "fixed", value: 5 } } : null,
    rules: [{ id, origin: active ? "template" : "custom", name: "Cash", description: null, type: "referrer_purchase_reward",
      priority: 1, isActive: active, config: { schemaVersion: 1, trigger: { event: "purchase" }, participantType: "referrer",
        reward: { type: "cash", amount: 5, unit: "fixed", currency: "USD" } } }],
  });
  core[toggle] = () => {
    active = false;
    return { programId, id, revision: 3, version: 2, isActive: false };
  };
  vi.stubGlobal("confirm", () => true);
  await open("/ws_a/prj_acme/partners/program-a");
  await waitFor(() => expect(button("Disable").disabled).toBe(false));
  click(button("Disable"));
  await waitFor(() => expect(button("Enable")).toBeTruthy());
  expect(requests(toggle).map(r => r.body)).toEqual([{ programId, revision: 2 }]);
});
