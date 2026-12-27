import { createRoot, type Root } from "react-dom/client";
import {
  legacyWidgetConfigSchema,
  legacyWidgetDefaults,
  validClassicVariable,
  type LegacyWidgetConfig,
} from "@refref/types";
import { ClassicPresentation } from "@refref/ui/components/referral-widget/classic-presentation";
import { apiOrigin, classicBase, privateRequest, referralCode } from "../lib/browser";
import { attachWidgetShadow } from "../widget/shadow";
import type { RefRefClient, RefRefCommand } from "./api";

// Only the direct UMD build defines this origin. Never read a host from the page query.
declare const __CLASSIC_API_ORIGIN__: string | undefined;
const direct = typeof __CLASSIC_API_ORIGIN__ === "undefined" ? undefined : __CLASSIC_API_ORIGIN__;
const script = document.currentScript;
const scriptOrigin = script && script instanceof HTMLScriptElement && script.src ? new URL(script.src).origin : null;

function attributionCode(): string | undefined {
  // Look up the live owner on every init. An absent code is authoritative,
  // including after revocation or expiry while the URL still has a code.
  const owner = Reflect.get(window, "RefRefAttribution");
  if (owner === undefined) return referralCode(location.search, () => document.cookie);
  const code = owner?.getCode?.();
  return typeof code === "string" && code ? code : undefined;
}

function issuedLink(link: string) {
  if (!URL.canParse(link) || /[\s\\<>?#]|%3c|%3e/i.test(link)) return false;
  const url = new URL(link);
  return !url.username && !url.password && url.pathname.length > 1 &&
    link.startsWith(`${apiOrigin(url.origin)}/`);
}

function install(queue: RefRefCommand[]) {
  type Attempt = { participantId?: string; pending?: Partial<LegacyWidgetConfig> };
  let current: Attempt | undefined;
  let design: { base: string; productId: string; config: LegacyWidgetConfig } | undefined;
  let config = legacyWidgetDefaults;
  let isOpen = false;
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  // A later parser-inserted attribution script can deny consent. Deferred
  // scripts run at "interactive", before DOMContentLoaded, not at "loading".
  let parsing: Promise<void> | undefined;
  if (document.readyState === "loading" || (document.readyState === "interactive" &&
      script instanceof HTMLScriptElement && script.defer && !script.async)) {
    const { promise, resolve } = Promise.withResolvers<void>();
    parsing = promise;
    document.addEventListener("DOMContentLoaded", () => {
      parsing = undefined;
      resolve();
    }, { once: true });
  }

  function render() {
    if (!config.referralLink || !document.body || !Object.is(Reflect.get(window, "RefRef"), api)) return;
    if (!root) {
      host = document.createElement("div");
      root = createRoot(attachWidgetShadow(host));
      document.body.appendChild(host);
    }
    root.render(<ClassicPresentation config={config} isOpen={isOpen} onOpenChange={setOpen} />);
  }
  function setOpen(open: boolean) {
    isOpen = open;
    render();
  }

  const api: RefRefClient = {
    async init(params) {
      if (!params || typeof params !== "object" || "getToken" in params || "mount" in params ||
          !("productId" in params || "participantId" in params))
        throw new TypeError("Invalid classic RefRef init");
      // Even a locally rejected classic init supersedes the prior identity,
      // in-flight response, mounted link and pending clipboard confirmation.
      current = undefined;
      config = legacyWidgetDefaults;
      root?.unmount();
      host?.remove();
      root = undefined;
      host = undefined;
      const { token, productId, participantId } = params;
      const base = classicBase(params.apiUrl, direct, location.origin, scriptOrigin);
      if (design?.base === base && design.productId === productId) config = design.config;
      else design = undefined;
      if (typeof productId !== "string" || !productId.trim() ||
          typeof participantId !== "string" || !participantId.trim() ||
          (token !== undefined && typeof token !== "string"))
        throw new TypeError("Invalid classic RefRef init");
      const attempt: Attempt = {};
      current = attempt;
      try {
        if (parsing) {
          await parsing;
          if (current !== attempt) return;
        }
        const refcode = attributionCode();
        const response = await fetch(`${base}/v1/widget/init`, {
          ...privateRequest,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token && { Authorization: `Bearer ${token}` }),
          },
          body: JSON.stringify({ productId, refcode }),
        });
        if (current !== attempt) return;
        if (!response.ok) throw new Error(`RefRef init refused (${response.status})`);
        const result = legacyWidgetConfigSchema.safeParse(await response.json());
        if (current !== attempt) return;
        if (!result.success || !issuedLink(result.data.referralLink))
          throw new Error("Invalid classic widget response");
        // Only a validated server design can survive reinitialization. Never
        // cache the participant's link or carry local edits to the next init.
        design = { base, productId, config: { ...result.data, referralLink: "" } };
        attempt.participantId = participantId;
        config = attempt.pending ? { ...result.data, ...attempt.pending } : result.data;
        delete attempt.pending;
        render();
      } catch (error) {
        if (current !== attempt) return;
        current = undefined;
        config = design?.config ?? legacyWidgetDefaults;
        // JSON errors may contain the response; never publish them to the host.
        if (error instanceof SyntaxError) throw new Error("Invalid classic widget response");
        throw error;
      }
    },
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!isOpen),
    get isOpen() { return isOpen; },
    getConfig: () => structuredClone(config),
    setConfig(patch) {
      const result = legacyWidgetConfigSchema.safeParse({ ...config, ...patch });
      if (!result.success || result.data.referralLink !== config.referralLink ||
          (patch.cssVariables && Object.entries(patch.cssVariables).some(([key, value]) => !validClassicVariable(key, value))))
        throw new TypeError("Invalid classic RefRef configuration");
      config = result.data;
      if (current && !current.participantId) {
        const edits = current.pending ??= {};
        for (const key of Object.keys(config) as (keyof LegacyWidgetConfig)[]) {
          if (key !== "referralLink" && Object.hasOwn(patch, key))
            Reflect.set(edits, key, config[key]);
        }
      }
      render();
    },
    push(command) {
      if (!Array.isArray(command)) return;
      switch (command[0]) {
        case "init":
          // A queued init cannot return a promise to the original caller.
          void api.init(command[1]).catch(() => console.error("RefRef init failed"));
          break;
        case "setConfig":
          try { api.setConfig(command[1]); }
          catch (error) {
            if (!(error instanceof TypeError)) throw error;
            console.error("Invalid classic RefRef configuration");
          }
          break;
        case "open": case "close": case "toggle": case "getConfig":
          api[command[0]]();
      }
    },
  };
  Reflect.set(window, "RefRef", api);
  if (!document.body) document.addEventListener("DOMContentLoaded", render, { once: true });
  for (const command of queue) api.push(command);
  queue.length = 0;
}

// Classic declarations belong to the classic distribution only. A second
// script, including the other protocol, must never replace a live API.
const previous: unknown = Reflect.get(window, "RefRef");
if (previous === undefined || Array.isArray(previous)) install(previous ?? []);
