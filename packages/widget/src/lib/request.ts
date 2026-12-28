import { widgetStore } from "./store";

/** A request that the API refused for good (401): the session of the token ended. */
export class SessionEnded extends Error {}

// The two activity reads often hit the same expired bearer concurrently.
let refresh: { session: number; pending: Promise<string> } | undefined;

/**
 * Sends a Widget API request with `token`, the Widget JWT of the `init` of
 * `session`. When the API refuses an expired token (401), it gets a new one
 * from the `getToken` function of the `init`, keeps it, and sends the
 * request once more. Without `getToken`, when it fails, or after a later
 * `init`, it returns the refusal.
 */
export async function sendWithToken(
  session: number,
  token: string,
  request: (token: string) => Promise<Response>,
) {
  const response = await request(token);
  const current = () => {
    const state = widgetStore.getState();
    return state.session === session && state.activity.state !== "ended";
  };
  const { getToken, token: latest } = widgetStore.getState();
  if (response.status !== 401 || !getToken || !current()) return response;
  if (latest && latest !== token) return request(latest);
  let fresh: string;
  try {
    if (refresh?.session !== session) refresh = { session, pending: getToken() };
    fresh = await refresh.pending;
  } catch {
    console.error("RefRef getToken failed");
    return response;
  } finally {
    if (refresh?.session === session) refresh = undefined;
  }
  if (!current() || typeof fresh !== "string" || !fresh.trim()) return response;
  if (widgetStore.getState().token !== fresh) widgetStore.setState({ token: fresh });
  return request(fresh);
}
