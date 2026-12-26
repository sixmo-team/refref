import { widgetInitResponseSchema } from "@refref/api-contracts/v1";
import {
  defaultWidgetConfig,
  widgetConfigPatchSchema,
  type WidgetConfigPatch,
  type WidgetConfigType,
} from "@refref/types";
import { emptyActivity, emptyBrand, widgetStore } from "@/lib/store";
import { apiErrorOf } from "./api-error";
import { sampleOffer } from "@refref/ui/lib/widget-samples";
import { demoActivity, loadActivity, readSeenRewardAt } from "./rewards";
import { SessionEnded, sendWithToken } from "./request";
import { apiOrigin, privateRequest } from "./browser";
import type { InitParams, RefRef, RefRefClient, RefRefCommand } from "../widget/api";

/** The sharing link of demo mode. */
const demoReferralLink = "https://example.com/r/demo";

function applyConfig(input: unknown) {
  const patch = widgetConfigPatchSchema.safeParse(input);
  if (!patch.success) return patch.error;
  widgetStore.getState().setConfig(patch.data);
}

// Define the store state type
class RefRefImpl implements RefRef {
  private static instance?: RefRefImpl;
  private store: typeof widgetStore;

  private constructor() {
    // Get the raw store API without the React hooks
    this.store = widgetStore;
  }

  static getInstance(): RefRefImpl {
    return (RefRefImpl.instance ??= new RefRefImpl());
  }

  async init(params: InitParams) {
    if (!params || typeof params !== "object" || "productId" in params || "participantId" in params)
      throw new TypeError("Invalid Core RefRef init");
    const { token, getToken, apiUrl, demo, mount } = params;
    const session = this.store.getState().session + 1;
    this.store.setState({
      session,
      token,
      projectId: undefined,
      getToken,
      initialized: false,
      config: defaultWidgetConfig,
      brand: emptyBrand,
      showBranding: true,
      anchor: null,
      apiUrl: undefined,
      participantId: "",
      status: "not_enrolled",
      referralLinks: {},
      demo: false,
      offer: null,
      rewardsOnly: false,
      activity: emptyActivity,
      latestRewardAt: null,
      seenRewardAt: null,
      tab: "share",
      mount,
    });
    // Demo mode shows example data and makes no network call.
    if (demo) {
      this.store.setState({
        initialized: true,
        apiUrl: undefined,
        demo: true,
        participantId: "demo",
        status: "enrolled",
        referralLinks: { demo: demoReferralLink },
        config: { ...defaultWidgetConfig, referralLink: demoReferralLink },
        brand: { ...emptyBrand, name: "Demo" },
        offer: sampleOffer,
        activity: demoActivity,
        latestRewardAt: demoActivity.summary?.latestRewardAt ?? null,
      });
      return;
    }
    try {
      // Use provided apiUrl or fall back to build-time configured URL
      const baseUrl = apiOrigin(apiUrl === undefined ? import.meta.env.VITE_REFREF_API_ENDPOINT : apiUrl);
      if (typeof token !== "string" || !token.trim()) throw new TypeError("Missing Widget token");
      // Init has no body: the token names the Program and the participant.
      const response = await sendWithToken(session, token, (bearer) =>
        fetch(`${baseUrl}/v1/widget/init`, {
          ...privateRequest,
          method: "POST",
          headers: { Authorization: `Bearer ${bearer}` },
        }),
      );

      if (this.store.getState().session !== session) return;
      if (!response.ok) {
        // The Widget shows only the message of the API error envelope.
        const message =
          (await apiErrorOf(response))?.message ??
          "Failed to initialize widget";
        throw response.status === 401
          ? new SessionEnded(message)
          : new Error(message);
      }

      const parsed = widgetInitResponseSchema.safeParse(await response.json());
      // A later init replaced this one.
      if (this.store.getState().session !== session) return;
      if (!parsed.success) throw new Error("Invalid Widget response");
      const data = parsed.data;

      // Without an open enrollment, the history of the Program gives the
      // Rewards tab only.
      const shown = data.status === "enrolled" ? data : data.history;
      this.store.setState({
        initialized: true,
        projectId: data.projectId,
        participantId: data.participantId,
        status: data.status,
        apiUrl: baseUrl,
        showBranding: shown?.showBranding ?? true,
        referralLinks: Object.fromEntries(
          data.referralLinks.flatMap((link) =>
            link.url ? [[link.refCodeId, link.url]] : [],
          ),
        ),
        config: shown?.widgetConfig ?? defaultWidgetConfig,
        brand: shown?.brand ?? emptyBrand,
        offer: data.status === "enrolled" ? data.offer : null,
        rewardsOnly: data.status !== "enrolled" && shown !== null,
        latestRewardAt: shown?.latestRewardAt ?? null,
        seenRewardAt: shown
          ? readSeenRewardAt(
              data.projectId,
              data.participantId,
              shown.latestRewardAt,
            )
          : null,
      });
      // The first pages of the Rewards tab load now, while the token is
      // fresh; the Widget shows them only for a Program.
      if (shown) await loadActivity();
    } catch (error) {
      console.error("Failed to initialize RefRef widget");
      if (error instanceof SyntaxError) throw new Error("Invalid Widget response");
      throw error;
    }
  }

  open() {
    this.store.setState({ isOpen: true, anchor: null });
  }

  close() {
    this.store.setState({ isOpen: false });
  }

  toggle() {
    this.store.setState((state) => ({ isOpen: !state.isOpen }));
  }

  get isOpen() {
    return this.store.getState().isOpen;
  }

  setConfig(config: WidgetConfigPatch) {
    const error = applyConfig(config);
    if (error) throw error;
  }

  getConfig(): WidgetConfigType {
    return this.store.getState().config;
  }
}

// Initialize RefRef on window
// Hybrid proxy pattern: supports both .push and method calls forever

/** A command array before the script loads, then the proxy created below. */
type RefRefGlobal = RefRefCommand[] | RefRefClient;

declare global {
  interface Window {
    RefRef: RefRefGlobal;
  }
}

function callRefRef(api: RefRef, method: keyof RefRef, args: unknown[]) {
  const fn = api[method];
  if (typeof fn === "function") {
    return (fn as (...args: unknown[]) => unknown).apply(api, args);
  }
}

/** Runs a queued or pushed command. `init` logs its own failure. */
function runCommand(api: RefRef, command: RefRefCommand) {
  if (!Array.isArray(command)) return;
  switch (command[0]) {
    case "init":
      void api.init(command[1] as InitParams).catch(() => undefined);
      break;
    case "setConfig":
      if (applyConfig(command[1])) console.error("Invalid RefRef configuration");
      break;
    case "open": case "close": case "toggle": case "getConfig":
      api[command[0]]();
  }
}

// Store the real API instance and command queue
let refRefApi: RefRef | null = null;
const commandQueue: RefRefCommand[] = Array.isArray(window.RefRef)
  ? window.RefRef
  : [];

// Proxy handler to support both .push and method calls
const handler: ProxyHandler<object> = {
  get(_target, prop) {
    if (prop === "push") {
      return (cmd: RefRefCommand) => {
        if (refRefApi) {
          runCommand(refRefApi, cmd);
        } else {
          commandQueue.push(cmd);
        }
      };
    }
    // isOpen is state, not a command, so read it at once
    if (prop === "isOpen") return widgetStore.getState().isOpen;
    const method = prop as keyof RefRef;
    // If API is ready, call the method; other properties do not exist
    if (refRefApi) {
      const api = refRefApi;
      return typeof api[method] === "function"
        ? (...args: unknown[]) => callRefRef(api, method, args)
        : undefined;
    }
    // Otherwise, a function that runs the command if the API is ready when
    // it is called, or else queues it. `RefRef.init({ token: await … })`
    // reads `init` before the await, while the page loads, and calls it
    // after the queue ran.
    return (...args: unknown[]) => {
      if (refRefApi) return callRefRef(refRefApi, method, args);
      commandQueue.push([method, ...args]);
    };
  },
  // Support property access for isOpen/getConfig
  getOwnPropertyDescriptor(_target, prop) {
    if (refRefApi && (prop === "isOpen" || prop === "getConfig")) {
      return {
        configurable: true,
        enumerable: true,
        value: refRefApi[prop],
      };
    }
    return undefined;
  },
};

// The first bundle owns the document. Importing the other protocol must not
// replace its API or attach a second launcher or trigger listener.
export const ownsWidget = window.RefRef === undefined || Array.isArray(window.RefRef);
if (ownsWidget) window.RefRef = new Proxy({}, handler) as RefRefGlobal;

export const initRefRef = () => {
  const refRef = RefRefImpl.getInstance();
  refRefApi = refRef;
  // Process any queued commands
  while (commandQueue.length > 0) {
    runCommand(refRef, commandQueue.shift()!);
  }
  return refRef;
};
