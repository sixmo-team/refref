import { useEffect, useRef, useState } from "react";
import { QueryCache, QueryClient, useQuery, type QueryFunction, type QueryKey } from "@tanstack/react-query";
import type { PortalOperation, PortalRequest, PortalResponse } from "@refref/api-contracts/apps/v1";
import { config } from "./config";
import { appsRequest, ConsoleError } from "./console-client";

export async function partnerClient<K extends PortalOperation>(
  operation: K, input: PortalRequest<K>, signal?: AbortSignal, expectedUserId?: string,
): Promise<PortalResponse<K>> {
  const { portalRoutes, portalContracts } = await import("@refref/api-contracts/apps/v1");
  const route = portalRoutes[operation];
  if (route.method !== "GET" && !expectedUserId)
    throw new ConsoleError(403, "FORBIDDEN", "Check your session before continuing.");
  return appsRequest({ baseURL: config.coreURL }, operation, route, portalContracts[operation], input,
    { signal, expectedUserId });
}

// One submission per form, including two clicks before React disables the button.
// Keep the input and result out of the shared mutation cache.
export function usePartnerWrite() {
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => () => active.current?.abort(), []);

  function begin() {
    if (active.current) return;
    active.current = new AbortController();
    setPending(true);
    return active.current.signal;
  }

  function release() {
    active.current = null;
    setPending(false);
  }

  return { pending, begin, release };
}

// A private read lives only with its mounted view, outside the Console cache,
// its automatic focus refetches and its 401 redirect. Consume the Query signal
// so switching identity, filters or edition cancels the previous request.
export function usePrivateQuery<T>(
  queryKey: QueryKey,
  queryFn: QueryFunction<T>,
  refuse?: (error: unknown) => boolean,
) {
  // Handle a refusal at settlement, even if the user dismisses the view
  // before the observer renders. Cancelled requests skip the cache handler.
  const [client] = useState(() => new QueryClient({ queryCache: new QueryCache({ onError: refuse }) }));
  return useQuery({ queryKey, queryFn, retry: false, gcTime: 0, networkMode: "always" }, client);
}
