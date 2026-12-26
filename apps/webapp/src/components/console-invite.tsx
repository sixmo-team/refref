import { lazy, Suspense, useId, useLayoutEffect, useRef, useState } from "react";
import { Gift } from "lucide-react";
import { inputRefcodeSchema } from "@refref/api-contracts/v1";
import type { LegacyWidgetConfig } from "@refref/types";
import { Button } from "@refref/ui/components/ui/button";
import { consoleClient } from "../lib/console";
import { ConsoleError } from "../lib/console-client";
import { config } from "../lib/config";
import { tr } from "../lib/partner-language";
import { queryClient } from "../lib/query-client";

// Do not load the widget in an authenticated shell until the user opts in.
const ClassicPresentation = lazy(async () => ({
  default: (await import("@refref/ui/components/referral-widget/classic-presentation")).ClassicPresentation,
}));

/** Only this query field may follow the protected root/workspace redirects. */
export function inviteRefcode(search: string) {
  if (!config.consoleInviteEnabled) return;
  const codes = new URLSearchParams(search).getAll("refcode");
  if (codes.length === 1) return inputRefcodeSchema.safeParse(codes[0]).data;
}

function cookieCode() {
  const values = document.cookie.split(/;\s*/).filter(value => value.startsWith("refref-refcode="));
  if (values.length !== 1) return;
  try { return inputRefcodeSchema.safeParse(decodeURIComponent(values[0]!.slice("refref-refcode=".length))).data; }
  catch { return; } // A malformed cookie is not evidence of attribution.
}

type Props = { userId: string; workspaceId: string; search: string };

export function ConsoleInvite(props: Props) {
  if (!config.consoleInviteEnabled) return null;
  return <SessionInvite key={JSON.stringify([props.userId, props.workspaceId])} {...props} />;
}

function SessionInvite({ userId, workspaceId, search }: Props) {
  const explanation = useId();
  const launch = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const incoming = useRef<string | null | undefined>(undefined);
  const [widget, setWidget] = useState<LegacyWidgetConfig>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  useLayoutEffect(() => {
    if (new URLSearchParams(search).has("refcode")) incoming.current = inviteRefcode(search) ?? null;
  }, [search]);
  useLayoutEffect(() => {
    // SessionWatcher unmounts the shell at logout. A refusal elsewhere in
    // this same shell can revoke access while this request is in flight.
    function revoke() {
      request.current?.abort();
      request.current = null;
      incoming.current = undefined;
      setPending(false);
      setWidget(undefined);
    }
    function invalidate(event: { type: string; action?: { type: string; error?: unknown } }) {
      const failure = event.action?.error;
      if (event.type === "updated" && event.action?.type === "error" && failure instanceof ConsoleError &&
        (failure.status === 401 || failure.status === 403)) revoke();
    }
    const queries = queryClient.getQueryCache().subscribe(invalidate);
    const mutations = queryClient.getMutationCache().subscribe(invalidate);
    window.addEventListener("pagehide", revoke);
    return () => {
      request.current?.abort();
      queries();
      mutations();
      window.removeEventListener("pagehide", revoke);
    };
  }, []);

  async function open() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError(undefined);
    const refcode = incoming.current === undefined ? cookieCode() : incoming.current;
    try {
      const result = await consoleClient(workspaceId, "console.invite", refcode ? { refcode } : {}, undefined,
        { expectedUserId: userId, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (refcode) document.cookie = `refref-refcode=${refcode}; Path=/; Max-Age=7776000; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
      incoming.current = undefined;
      setWidget(result);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ConsoleError && [401, 403].includes(failure.status)) incoming.current = undefined;
      setError(failure instanceof ConsoleError && failure.status === 409
        ? tr("Обратитесь к администратору для проверки участия.", "Ask your administrator to verify your participation.")
        : tr("Не удалось открыть приглашения. Проверьте доступ и повторите попытку.", "Couldn’t open invitations. Check your access and try again."));
    } finally {
      if (!controller.signal.aborted) { request.current = null; setPending(false); }
    }
  }

  return <>
    <div hidden={!!widget} className="px-4 pt-3 sm:px-6">
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        <p id={explanation} className="text-muted-foreground max-w-prose text-xs">
          {tr("Нажмите «Пригласить», чтобы вступить в программу рекомендаций сервиса и получить свою ссылку.",
            "Choose Invite friends to join this service’s referral program and get your own link.")}
        </p>
        <Button type="button" variant="outline" size="sm" aria-describedby={explanation} aria-haspopup="dialog"
          ref={launch} disabled={pending} onClick={() => void open()}>
          <Gift aria-hidden />{tr("Пригласить", "Invite friends")}
        </Button>
      </div>
      {error && <p role="alert" className="text-destructive mt-1 text-end text-sm">{error}</p>}
    </div>
    {widget && <Suspense fallback={<p role="status">{tr("Открываем приглашения…", "Opening invitations…")}</p>}>
      <ClassicPresentation config={widget} isOpen onOpenChange={open => {
        if (open) return;
        setWidget(undefined);
        requestAnimationFrame(() => launch.current?.focus({ preventScroll: true }));
      }} />
    </Suspense>}
  </>;
}
