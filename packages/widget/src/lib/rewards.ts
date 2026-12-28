import {
  widgetReferralsResponseSchema,
  widgetRewardsResponseSchema,
  type WidgetActivityQuery,
} from "@refref/api-contracts/v1";
import { sampleActivity } from "@refref/ui/lib/widget-samples";
import { privateRequest } from "./browser";
import { sendWithToken } from "./request";
import { widgetStore, type WidgetActivity } from "./store";

/**
 * The Rewards tab of the Widget: the referrals and the Rewards of the
 * participant of the Widget JWT in the Program of the token. The token
 * needs the `widget:read` scope. The pages stay in memory for the page
 * session; no Reward data goes to `localStorage`.
 */

/** The first pages are fresh for 60 seconds when the Rewards tab opens. */
const freshMs = 60_000;
let refreshing: number | undefined;

/** One page of a list, with the token of the current `init`. */
async function fetchPage<T>(
  list: "referrals" | "rewards",
  cursor: string | null,
  parse: (body: unknown) => T,
) {
  const { session, token, apiUrl } = widgetStore.getState();
  if (!token || !apiUrl) throw new Error("The Widget is not ready.");
  // The token names the Program; a page after the first has a cursor.
  const query = cursor
    ? `?${new URLSearchParams({ cursor } satisfies WidgetActivityQuery)}`
    : "";
  let sent = token;
  const response = await sendWithToken(session, token, (bearer) => {
    sent = bearer;
    return fetch(`${apiUrl}/v1/widget/${list}${query}`, {
      ...privateRequest,
      headers: { Authorization: `Bearer ${bearer}` },
    });
  });
  // Another page may have replaced even the retry's bearer in the meantime.
  if (response.status === 401 && widgetStore.getState().token === sent) update(session, { state: "ended" });
  if (!response.ok) throw new Error(`The ${list} read failed.`);
  return parse(await response.json());
}

const parseReferrals = (body: unknown) =>
  widgetReferralsResponseSchema.parse(body);
const parseRewards = (body: unknown) => widgetRewardsResponseSchema.parse(body);

/** Only `init` can replace an ended session, never an older read. */
function update(session: number, change: Partial<WidgetActivity>) {
  const state = widgetStore.getState();
  if (state.session !== session || state.activity.state === "ended") return;
  widgetStore.setState({
    activity: { ...state.activity, ...change },
    latestRewardAt: change.summary === undefined ? state.latestRewardAt : change.summary?.latestRewardAt ?? null,
  });
}

/**
 * Loads the first page of both lists. `init` calls it while the token is
 * fresh, so a host page without `getToken` still shows them after the
 * token ends; the Rewards tab reloads them when they are older than 60
 * seconds.
 */
export async function loadActivity() {
  const { session, demo, activity, status, rewardsOnly } =
    widgetStore.getState();
  // Only a Program shown by init has a Rewards tab.
  if (demo || refreshing === session || activity.state === "ended" || (status !== "enrolled" && !rewardsOnly)) return;
  refreshing = session;
  update(session, {
    state: activity.loadedAt === 0 ? "loading" : activity.state,
  });
  try {
    const [referrals, rewards] = await Promise.all([
      fetchPage("referrals", null, parseReferrals),
      fetchPage("rewards", null, parseRewards),
    ]);
    update(session, {
      state: "ready",
      summary: rewards.summary,
      referrals: referrals.items,
      referralsCursor: referrals.nextCursor,
      rewards: rewards.items,
      rewardsCursor: rewards.nextCursor,
      loadedAt: Date.now(),
    });
  } catch {
    console.error("Failed to load RefRef rewards");
    update(session, { state: "error" });
  } finally {
    if (refreshing === session) refreshing = undefined;
  }
}

/** Reloads the first pages when the Rewards tab opens and they are old. */
export function refreshActivity() {
  const { activity } = widgetStore.getState();
  if (activity.state === "loading" || activity.state === "ended") return;
  if (Date.now() - activity.loadedAt > freshMs) void loadActivity();
}

/** Loads the next page of one list and appends it. */
export async function loadMore(list: "referrals" | "rewards") {
  const { activity, session } = widgetStore.getState();
  const cursorKey = list === "referrals" ? "referralsCursor" : "rewardsCursor";
  const cursor = activity[cursorKey];
  if (!cursor || activity.state === "ended") return;
  try {
    const page =
      list === "referrals"
        ? await fetchPage("referrals", cursor, parseReferrals)
        : await fetchPage("rewards", cursor, parseRewards);
    const current = widgetStore.getState().activity;
    // A reload replaced the list, or another read already consumed the cursor.
    if (current.loadedAt !== activity.loadedAt || current[cursorKey] !== cursor || current.state === "ended") return;
    update(
      session,
      list === "referrals"
        ? {
            referrals: [
              ...current.referrals,
              ...(page as { items: WidgetActivity["referrals"] }).items,
            ],
            referralsCursor: page.nextCursor,
          }
        : {
            rewards: [
              ...current.rewards,
              ...(page as { items: WidgetActivity["rewards"] }).items,
            ],
            rewardsCursor: page.nextCursor,
          },
    );
  } catch {
    console.error("Failed to load more RefRef rewards");
  }
}

/** The key of the newest Reward that the participant saw. */
const seenKey = (projectId: string, participantId: string) =>
  `refref:rewards-seen:${projectId}:${participantId}`;

/**
 * The newest Reward that the participant saw on this browser, or null. A
 * page without storage gives `latestRewardAt`, so it shows no dot.
 */
export function readSeenRewardAt(
  projectId: string,
  participantId: string,
  latestRewardAt: string | null,
) {
  try {
    return localStorage.getItem(seenKey(projectId, participantId));
  } catch {
    return latestRewardAt;
  }
}

/** Opening the Rewards tab marks the newest Reward as seen. */
export function markRewardsSeen() {
  const { projectId, participantId, latestRewardAt } = widgetStore.getState();
  if (!latestRewardAt) return;
  widgetStore.setState({ seenRewardAt: latestRewardAt });
  if (!projectId) return;
  try {
    localStorage.setItem(seenKey(projectId, participantId), latestRewardAt);
  } catch {
    // No storage: the dot clears for this page only.
  }
}

/** A Reward is newer than the newest one that the participant saw. */
export const hasNewReward = (state: {
  latestRewardAt: string | null;
  seenRewardAt: string | null;
}) =>
  state.latestRewardAt !== null &&
  (state.seenRewardAt === null ||
    new Date(state.latestRewardAt) > new Date(state.seenRewardAt));

/** The example lists of demo mode. */
export const demoActivity: WidgetActivity = {
  ...sampleActivity("list", true),
  state: "ready",
  referralsCursor: null,
  rewardsCursor: null,
  loadedAt: Date.now(),
};
