import {
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryKey,
  type UseMutationOptions,
} from "@tanstack/react-query";
import { notFound, useParams, useRouteContext } from "@tanstack/react-router";
import type {
  ConsoleOperation,
  ConsoleRequest,
  ConsoleResponse,
} from "@refref/api-contracts/apps/v1";
import { isWorkspaceAdmin } from "@refref/types";
import { authClient } from "./auth-client";
import { config } from "./config";
import { ConsoleError, createConsoleClient } from "./console-client";

/** The Console client of core for this page. */
export const consoleClient = createConsoleClient({ baseURL: config.coreURL });

/**
 * The query of one Console operation. The key holds the Workspace ID of the
 * page and the Project ID, so the data of one Workspace
 * or Project never shows on the page of another. Without a Workspace, for
 * example on an account page, the query does not run.
 */
export const consoleQuery = <Operation extends ConsoleOperation>(
  workspaceId: string | null,
  operation: Operation,
  input: ConsoleRequest<Operation>,
  projectId?: string,
  expectedUserId?: string,
) =>
  queryOptions({
    queryKey: [
      "console",
      workspaceId,
      operation,
      { projectId: projectId ?? null, input, ...(expectedUserId && { expectedUserId }) },
    ] as const,
    ...(expectedUserId && { gcTime: 0 }),
    queryFn: ({ signal }) => {
      if (workspaceId === null)
        throw new Error(`${operation} needs the Workspace of the page`);
      return consoleClient(workspaceId, operation, input, projectId, { signal, expectedUserId });
    },
    enabled: workspaceId !== null,
  });

/**
 * The load error of a Project route. A `NOT_FOUND` refusal of core shows the
 * not-found view: the ID names no Project of the Workspace of the URL.
 */
export function projectLoadError(error: unknown): never {
  if (error instanceof ConsoleError && error.code === "NOT_FOUND")
    throw notFound();
  throw error;
}

/** The URL of a page of a Project. */
export const projectHref = (
  workspaceId: string,
  projectId: string,
  page: string,
): string => `/${workspaceId}/${projectId}/${page}`;

/**
 * The Workspace of the page: the one its URL names, or the last-used one
 * on a page without a Workspace in its URL (account settings).
 */
export const useWorkspaceId = (): string | null =>
  useRouteContext({
    strict: false,
    select: (context) => context.workspaceId ?? null,
  });

/** The Workspace ID of the URL; empty outside a Workspace page. */
export const useUrlWorkspaceId = (): string =>
  useParams({
    strict: false,
    select: (params) => params.workspaceId ?? "",
  });

/** `useQuery` of one Console operation in the Workspace of the page. */
export function useConsoleQuery<Operation extends ConsoleOperation>(
  operation: Operation,
  input: ConsoleRequest<Operation>,
  projectId?: string,
  { expectedUserId, ...options }: { enabled?: boolean; staleTime?: number; expectedUserId?: string } = {},
) {
  const workspaceId = useWorkspaceId();
  return useQuery({
    ...consoleQuery(workspaceId, operation, input, projectId, expectedUserId),
    ...options,
  });
}

/** Enrollment and payouts require a fresh grant, not a cached role left by a failed recheck. */
export function usePartnerAdmin(workspaceId: string, userId: string) {
  const session = authClient.useSession();
  const signedIn = !session.error && session.data?.user.id === userId && session.data.user.emailVerified;
  const role = useQuery({
    queryKey: ["workspace-role", workspaceId],
    queryFn: ({ signal }) => authClient.organization.getActiveMemberRole({
      query: { organizationId: workspaceId }, fetchOptions: { throw: true, signal },
    }),
    enabled: signedIn, retry: false, staleTime: 0, refetchOnMount: "always",
  });
  const checking = session.isPending || session.isRefetching || role.isFetching;
  const allowed = signedIn && role.isFetchedAfterMount && role.isSuccess && isWorkspaceAdmin(role.data.role);
  return { session, role, signedIn, checking, allowed };
}

/** The project loader already fetched the policy for this exact environment. */
export function usePartnerPrograms(projectId?: string) {
  const project = useQuery({
    ...consoleQuery(useWorkspaceId(), "project.get", {}, projectId),
    // The shell can also mount for a refused URL. Observe the loader's result
    // without initiating a second request for a missing or forbidden project.
    enabled: query => !!projectId && query.state.data !== undefined,
  });
  return project.isSuccess && project.data.partnerPrograms === true;
}

/**
 * Cursor reads share the usual invalidation prefix, but not the cache of a
 * single page. A customer preview already has the first 100 rows: wait for
 * "Load more" to fetch the first continuation, then refresh it normally.
 */
export function useConsoleHistory<
  Operation extends
    | "events.diagnosis"
    | "webhooks.attempts"
    | "events.purchases"
    | "rewards.getAll"
    | "events.getAll"
    | "referrals.getAll",
>(
  operation: Operation,
  input: ConsoleRequest<Operation>,
  projectId: string,
  preview?: readonly { id: string }[],
) {
  const workspaceId = useUrlWorkspaceId();
  const beforeId = preview?.at(-1)?.id;
  return useInfiniteQuery({
    queryKey: [
      "console",
      workspaceId,
      operation,
      { projectId, input },
      "history",
      beforeId,
    ],
    queryFn: ({ pageParam, signal }) =>
      consoleClient(
        workspaceId,
        operation,
        { ...input, beforeId: pageParam },
        projectId,
        { signal },
      ),
    initialPageParam: beforeId,
    getNextPageParam: (page) => {
      if ("evaluations" in page)
        return page.evaluations.length === page.evaluationsLimit
          ? page.evaluations.at(-1)?.id
          : undefined;
      const limit = operation === "webhooks.attempts" || operation === "events.purchases" ? 100 : 50;
      return page.length === limit ? page.at(-1)?.id : undefined;
    },
    enabled: (query) => Boolean(workspaceId && (!preview || query.state.data)),
    gcTime: 0,
  });
}

/** A user-bound write also affects the ordinary reads of this project, never another account. */
export function inConsoleProject(key: QueryKey, projectId: string, userId: string) {
  const scope = key[3];
  return typeof scope === "object" && scope !== null && "projectId" in scope && scope.projectId === projectId &&
    (!("expectedUserId" in scope) || scope.expectedUserId === userId);
}

/**
 * `useMutation` of one Console operation. After a success, the queries of
 * `invalidates` in the Workspace of the page load again.
 */
export function useConsoleMutation<Operation extends ConsoleOperation>(
  operation: Operation,
  {
    projectId,
    invalidates = [],
    expectedUserId,
    ...options
  }: {
    expectedUserId?: string;
    projectId?: string;
    invalidates?: ConsoleOperation[];
  } & Omit<
    UseMutationOptions<
      ConsoleResponse<Operation>,
      ConsoleError,
      ConsoleRequest<Operation>
    >,
    "mutationFn"
  > = {},
) {
  const client = useQueryClient();
  const workspaceId = useWorkspaceId();
  return useMutation({
    ...options,
    ...(expectedUserId && { gcTime: 0 }),
    mutationFn: (input) => {
      if (workspaceId === null)
        throw new Error(`${operation} needs the Workspace of the page`);
      return consoleClient(workspaceId, operation, input, projectId, { expectedUserId });
    },
    onSuccess: async (...args) => {
      for (const invalidated of invalidates)
        void client.invalidateQueries({
          queryKey: ["console", workspaceId, invalidated],
          predicate: projectId && expectedUserId
            ? query => inConsoleProject(query.queryKey, projectId, expectedUserId)
            : undefined,
        });
      await options.onSuccess?.(...args);
    },
  });
}

/**
 * The Project pair of the URL: the Live Project and its Sandbox, found by
 * either ID. A pair's Sandbox shows as its Live Project.
 */
export function useProjectPair() {
  const { projectId } = useParams({ strict: false });
  const projects = useConsoleQuery("project.getAll", {});
  return {
    projectId,
    projects,
    pair: projects.data?.find((item) =>
      [item.id, item.sandbox.id].includes(projectId ?? ""),
    ),
  };
}
