import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import type { PortalRequest } from "@refref/api-contracts/apps/v1";
import { Button } from "@refref/ui/components/ui/button";
import { authClient } from "../../lib/auth-client";
import { ConsoleError } from "../../lib/console-client";
import { authEntry } from "../../lib/partner-entry";
import { tr } from "../../lib/partner-language";
import { useSignOut } from "../../lib/sign-out";

type Withdrawal = PortalRequest<"requestPayout">;
const Access = createContext<{
  deny: (error: unknown) => boolean;
  withdrawal: Withdrawal | undefined;
  setWithdrawal: (request: Withdrawal | undefined) => void;
} | null>(null);

export function usePortalAccess() {
  const access = useContext(Access);
  if (!access) throw new Error("Missing portal session");
  return access;
}

export function usePortalRefusal() {
  return usePortalAccess().deny;
}

// A fresh boundary per identity. A refusal unmounts all private children;
// a late response from a previous owner cannot populate the next view.
function PrivateView({ children, onRetry, checking }: { children: ReactNode; onRetry: () => void; checking: boolean }) {
  const [denied, setDenied] = useState(false);
  // A focus refresh drops private DOM and reads, but a submitted payout may
  // already be reserved. Keep only its exact replay input in this session.
  const [withdrawal, setWithdrawal] = useState<Withdrawal>();
  const deny = useCallback((error: unknown) => {
    if (!(error instanceof ConsoleError) || ![401, 403, 404].includes(error.status)) return false;
    setWithdrawal(undefined);
    setDenied(true);
    return true;
  }, []);
  const signOut = useSignOut();
  if (checking) return null;
  return (
    <main className="mx-auto w-full max-w-5xl space-y-6 p-5 sm:p-8">
      <nav className="flex flex-wrap items-center gap-4 border-b pb-4 text-sm">
        <Link to="/participant-portal" className="mr-auto font-semibold">{tr("Кабинет партнёра", "Partner portal")}</Link>
        <Link to="/settings/account/profile">{tr("Профиль", "Profile")}</Link>
        <Button size="sm" variant="outline" onClick={signOut}>{tr("Выйти", "Sign out")}</Button>
      </nav>
      {denied ? <section role="alert" className="space-y-3">
        <p>{tr("Доступ отозван или программа недоступна.", "Access changed or the program is unavailable.")}</p>
        <Button onClick={onRetry}>{tr("Проверить доступ", "Check access")}</Button>
      </section> : <Access.Provider value={{ deny, withdrawal, setWithdrawal }}>{children}</Access.Provider>}
    </main>
  );
}

export function PortalSession({ children, join = false }: { children: (userId: string) => ReactNode; join?: boolean }) {
  const { data, error, isPending, isRefetching, refetch } = authClient.useSession();
  const location = useLocation();
  const [check, setCheck] = useState(0);
  const user = data?.user;
  const pending = isPending || isRefetching;
  const screen = !user ? (join ? "sign-up" : "sign-in") : !user.emailVerified ? "email-verification" : null;
  useEffect(() => {
    if (pending || error || !screen) return;
    const origin = window.location.origin;
    const destination = origin + location.pathname + (join ? "" : location.searchStr);
    const target = authEntry(screen, new URLSearchParams({ redirectTo: destination }).toString(), origin);
    if (target) window.location.replace(target);
  }, [screen, error, pending, location.pathname, location.searchStr, join]);
  const retry = () => { void Promise.resolve(refetch()).then(() => setCheck(n => n + 1)); };
  if (error) return <Button onClick={retry}>{tr("Повторить вход", "Retry sign-in")}</Button>;
  const sessionId = data?.session?.id;
  return <>
    {(pending || screen || !sessionId) && <p role="status">{tr("Проверяем доступ…", "Checking access…")}</p>}
    {!isPending && !screen && user && sessionId &&
      <PrivateView key={JSON.stringify([user.id, sessionId, location.searchStr, check])} onRetry={retry} checking={isRefetching}>
        {children(user.id)}
      </PrivateView>}
  </>;
}
