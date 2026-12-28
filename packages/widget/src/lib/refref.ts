import { widgetInitResponseSchema } from "@refref/api-contracts/v1";
import {
  defaultWidgetConfig,
  mergeWidgetConfig,
  widgetConfigPatchSchema,
  type WidgetConfigPatch,
  type WidgetConfigType,
} from "@refref/types";
import { emptyBrand, widgetStore } from "@/lib/store";
import { apiErrorOf } from "./api-error";
import { sampleOffer } from "@refref/ui/lib/widget-samples";
import { demoActivity, loadActivity, readSeenRewardAt } from "./rewards";
import { SessionEnded, sendWithToken } from "./request";
import { apiOrigin, privateRequest } from "./browser";
import type { InitParams, RefRef, RefRefClient, RefRefCommand } from "../widget/api";

/** The sharing link of demo mode. */
const demoReferralLink = "https://example.com/r/demo";

// Commands can run while the authenticated init is fetching its base design.
let pendingConfig: WidgetConfigPatch[] | undefined;

function applyConfig(input: unknown) {
  const patch = widgetConfigPatchSchema.safeParse(input);
  if (!patch.success) return patch.error;
  const state = widgetStore.getState();
  if (pendingConfig || state.rewardsOnly) {
    delete patch.data.referralLink;
    delete patch.data.referralCode;
  }
  pendingConfig?.push(patch.data);
  state.setConfig(patch.data);
}

const api: RefRef = {
  async init(params) {
    if (!params || typeof params !== "object" || "productId" in params || "participantId" in params)
      throw new TypeError("Invalid Core RefRef init");
    const { token, getToken, apiUrl, demo, mount } = params;
    const { session: previous, app, isOpen } = widgetStore.getState();
    const session = previous + 1;
    pendingConfig = demo ? undefined : [];
    // Only the WebView bridge and a floating open request belong to the page.
    // Replace the whole session before fetching, even when init later fails.
    widgetStore.setState({
      ...widgetStore.getInitialState(),
      session,
      app,
      isOpen: !mount && isOpen,
      token,
      getToken,
      mount,
    }, true);
    // Demo mode shows example data and makes no network call.
    if (demo) {
      widgetStore.setState({
        initialized: true,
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

      if (widgetStore.getState().session !== session) return;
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
      if (widgetStore.getState().session !== session) return;
      if (!parsed.success) throw new Error("Invalid Widget response");
      const data = parsed.data;

      // Without an open enrollment, the history of the Program gives the
      // Rewards tab only.
      const shown = data.status === "enrolled" ? data : data.history;
      let config = shown?.widgetConfig ?? defaultWidgetConfig;
      for (const patch of pendingConfig ?? []) config = mergeWidgetConfig(config, patch);
      pendingConfig = undefined;
      widgetStore.setState({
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
        config,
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
      if (widgetStore.getState().session === session) pendingConfig = undefined;
      console.error("Failed to initialize RefRef widget");
      if (error instanceof SyntaxError) throw new Error("Invalid Widget response");
      throw error;
    }
  },

  open() {
    if (!widgetStore.getState().mount) widgetStore.setState({ isOpen: true, anchor: null });
  },

  close() {
    widgetStore.getState().setIsOpen(false);
  },

  toggle() {
    const state = widgetStore.getState();
    if (!state.mount) state.toggle();
  },

  get isOpen() {
    return widgetStore.getState().isOpen;
  },

  setConfig(config) {
    const error = applyConfig(config);
    if (error) throw error;
  },

  getConfig(): WidgetConfigType {
    return structuredClone(widgetStore.getState().config);
  },
};

declare global {
  interface Window {
    RefRef: RefRefCommand[] | RefRefClient;
  }
}

let commandQueue: RefRefCommand[] | undefined = Array.isArray(window.RefRef) ? window.RefRef : [];

/** Runs a queued or pushed command. `init` logs its own failure. */
function push(command: RefRefCommand) {
  if (!Array.isArray(command)) return;
  if (commandQueue) {
    commandQueue.push(command);
    return;
  }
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

// Only the first bundle installs an API and a launcher in this document.
export const ownsWidget = window.RefRef === undefined || Array.isArray(window.RefRef);
if (ownsWidget) {
  window.RefRef = new Proxy({} as RefRefClient, {
    get(_target, prop) {
      if (prop === "push") return push;
      if (!Object.hasOwn(api, prop)) return undefined;
      const method = prop as keyof RefRef;
      const value = api[method];
      if (!commandQueue || typeof value !== "function") return value;
      // RefRef.init({ token: await … }) can read init before DOM ready and
      // invoke it afterwards. Check the queue at invocation, not only at read.
      return (...args: unknown[]) => {
        if (!commandQueue) return Reflect.apply(value, api, args) as unknown;
        commandQueue.push([method, ...args]);
      };
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (!commandQueue && (prop === "isOpen" || prop === "getConfig"))
        return { configurable: true, enumerable: true, value: api[prop] };
    },
  });
}

export const initRefRef = () => {
  if (commandQueue) {
    const queued = commandQueue;
    commandQueue = undefined;
    for (const command of queued) push(command);
    queued.length = 0;
  }
  return api;
};
