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
    { signal, expectedUserId }) as Promise<PortalResponse<K>>;
}
