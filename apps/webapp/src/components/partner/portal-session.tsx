import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import { authClient } from "../../lib/auth-client";
import { ConsoleError } from "../../lib/console-client";
import { authEntry } from "../../lib/partner-entry";
import { tr } from "../../lib/partner-language";
import { useSignOut } from "../../lib/sign-out";

const Refusal = createContext<((error: unknown) => boolean) | null>(null);

export function usePortalRefusal() {
  const deny = useContext(Refusal);
  if (!deny) throw new Error("Missing portal session");
  return deny;
}

// A fresh boundary per identity. A refusal unmounts all private children;
// a late response from a previous owner cannot populate the next view.
function PrivateView({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  const [denied, setDenied] = useState(false);
  const deny = useCallback((error: unknown) => {
    if (!(error instanceof ConsoleError) || ![401, 403, 404].includes(error.status)) return false;
    setDenied(true);
    return true;
  }, []);
  const signOut = useSignOut();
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
      </section> : <Refusal.Provider value={deny}>{children}</Refusal.Provider>}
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
  if (pending || screen || !user) return <p role="status">{tr("Проверяем доступ…", "Checking access…")}</p>;
  return <PrivateView key={`${user.id}:${check}`} onRetry={retry}>{children(user.id)}</PrivateView>;
}
