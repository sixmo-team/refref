import { createAuthClient } from "better-auth/react";
import {
  inferAdditionalFields,
  organizationClient,
} from "better-auth/client/plugins";
import { apiKeyClient } from "@better-auth/api-key/client";
import { config } from "./config";
import { z } from "zod";
import { collectDirectory } from "./active-workspace";

/**
 * The connection of the Better Auth client of the Console to core: at
 * `/api/auth/*` of `VITE_CORE_URL`, with the session cookie of core.
 */
const authClientOptions = {
  baseURL: config.coreURL,
  fetchOptions: {
    credentials: "include",
    // Better Auth keeps the `fetch` of the moment it creates the client. This
    // reads `fetch` at each call, as the Console client does, so that a test
    // that replaces `fetch` later gets the requests.
    customFetchImpl: (input, init) => fetch(input, init),
  },
} satisfies Parameters<typeof createAuthClient>[0];

/**
 * The Better Auth client of core. The session user carries the last-used
 * Workspace, which a client cannot set.
 */
const client = createAuthClient({
  ...authClientOptions,
  plugins: [
    organizationClient(),
    apiKeyClient(),
    inferAdditionalFields({
      user: {
        lastActiveOrganizationId: {
          type: "string",
          required: false,
          input: false,
        },
      },
    }),
  ],
});

const id = z.string().min(1).max(128);
const workspace = z.object({ id, name: z.string(), slug: z.string().nullish().transform(s => s ?? ""),
  logo: z.string().nullable(), createdAt: z.coerce.date() });
const invitation = z.object({ id, organizationId: id, email: z.string(), role: z.string().nullable(),
  status: z.string(), inviterId: id, invitedBy: z.string(), createdAt: z.coerce.date(), expiresAt: z.coerce.date() });

type Options = { fetchOptions?: { signal?: AbortSignal; throw?: boolean } };
async function directory<T extends { id: string }>(
  resource: "workspaces" | "invitations", item: z.ZodType<T>, options: Options, organizationId?: string,
) {
  const url = new URL(`/api/auth/refref/${resource}`, config.coreURL);
  if (organizationId) url.searchParams.set("organizationId", organizationId);
  const page = z.object({ userId: id, items: z.array(item).max(100), nextCursor: id.optional() });
  try {
    const result = await collectDirectory<T>(async after => {
      if (after) url.searchParams.set("after", after);
      const response = await fetch(url, { credentials: "include", redirect: "error", cache: "no-store",
        signal: options.fetchOptions?.signal });
      if (!response.ok) throw new Error("Directory unavailable");
      const parsed = page.parse(await response.json());
      return { userId: parsed.userId, items: parsed.items, nextCursor: parsed.nextCursor };
    });
    return options.fetchOptions?.throw ? result.data : result;
  } catch (error) {
    if (options.fetchOptions?.signal?.aborted || options.fetchOptions?.throw) throw error;
    return { data: null, error: { message: "Directory unavailable" } };
  }
}

export const listWorkspaceInvitations = (organizationId: string, options: Options) =>
  directory("invitations", invitation.refine(row => row.organizationId === organizationId), options, organizationId);

// Keep BA's session, permissions and mutations. Replace only the read with no cursor.
const organizations = new Proxy(client.organization, {
  get(target, key, receiver) {
    if (key === "list") return (options: Options = {}) => directory("workspaces", workspace, options);
    return Reflect.get(target, key, receiver) as unknown;
  },
});
export const authClient = new Proxy(client, {
  get: (target, key, receiver) => key === "organization" ? organizations : Reflect.get(target, key, receiver) as unknown,
});
