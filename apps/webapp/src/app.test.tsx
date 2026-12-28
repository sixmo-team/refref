// @vitest-environment jsdom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryHistory, createRootRoute, createRouter, isRedirect } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { projectWebsite } from "./lib/project-onboarding";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
// jsdom has no Web Animations API, and Base UI reads the running animations.
Reflect.set(Element.prototype, "getAnimations", () => []);

// The Better Auth client of core, with the state of one signed-in user.
const auth = vi.hoisted(() => {
  const organizations = [
    {
      id: "ws_a",
      name: "Alpha",
      slug: "alpha",
      logo: null,
      createdAt: 0,
    },
    { id: "ws_b", name: "Beta", slug: "beta", logo: null, createdAt: 0 },
  ];
  const state = {
    signedIn: true,
    userId: "user-a",
    activeOrganizationId: "ws_a" as string | null,
    lastActiveOrganizationId: null as string | null,
    role: "owner",
  };
  const session = () =>
    state.signedIn
      ? {
          user: {
            id: state.userId,
            name: "Ada",
            email: "ada@example.test",
            emailVerified: true,
            image: null,
            lastActiveOrganizationId: state.lastActiveOrganizationId,
          },
          session: { activeOrganizationId: state.activeOrganizationId },
        }
      : null;
  // A store, so that the session hooks render again after a change.
  const listeners = new Set<() => void>();
  let snapshot = {
    data: session(),
    error: null,
    isPending: false,
    isRefetching: false,
  };
  const notify = (refreshing = false) => {
    snapshot = { ...snapshot, data: session(), isPending: refreshing, isRefetching: refreshing };
    listeners.forEach((listener) => listener());
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return {
    state,
    organizations,
    notify,
    subscribe,
    snapshot: () => snapshot,
    setActive: (organizationId: string) => {
      state.activeOrganizationId = organizationId;
      state.lastActiveOrganizationId = organizationId;
      notify();
    },
  };
});

const authClient = vi.hoisted(() => ({
  getSession: vi.fn(),
  organization: {
    list: vi.fn(),
    setActive: vi.fn(),
    getActiveMemberRole: vi.fn(),
  },
  apiKey: { delete: vi.fn() },
  $fetch: vi.fn(),
  useSession: vi.fn(),
  useListOrganizations: vi.fn(),
  useActiveOrganization: vi.fn(),
}));
vi.mock("./lib/auth-client", () => ({ authClient }));
// The routes start to load the better-auth-ui cards, a large module, and no
// test here waits for it. A load that ends after the last test fails the run.
vi.mock("./components/settings/better-auth-cards", () => ({
  WorkspaceGeneralCards: () => <p>Workspace general cards</p>,
  WorkspaceMembersCards: () => <p>Workspace members cards</p>,
  ProfileCards: () => <p>Profile cards</p>,
}));

import { appsV1Prefix, consoleContracts, consoleRoutes } from "@refref/api-contracts/apps/v1";
import { queryClient } from "./lib/query-client";
import { App, createAppRouter } from "./router";
import { Route as signedInRoute } from "./routes/_app";

const core = "http://localhost:3004";
const at = "2026-09-28T10:11:12.345Z";
const project = (slug: string, name: string) => ({
  id: `prj_${slug}`,
  workspaceId: "ws_a",
  environment: "live",
  liveProjectId: null,
  name,
  slug,
  logo: null,
  logoDark: null,
  icon: null,
  brandColor: null,
  url: `https://${slug}.example.test` as string | null,
  playPackageName: null,
  appStoreId: null,
  androidRedirect: false,
  iosInterstitial: false,
  metadata: null as string | null,
  qualifyingEventTypes: ["signup", "purchase"],
  createdAt: at,
  updatedAt: at,
});
/** The Projects of each Workspace, as core lists them. */
const projects: Record<string, ReturnType<typeof project>[]> = {};
const blockedSites = new Set<string>();

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
/** The URL of a fetch call. */
const urlOf = (input: URL | RequestInfo) =>
  new URL(input instanceof Request ? input.url : input);
function requestBody(init?: RequestInit): unknown {
  if (typeof init?.body !== "string") throw new Error("Expected a JSON request");
  return JSON.parse(init.body);
}
const projectsPath = `${appsV1Prefix}${consoleRoutes["project.getAll"].path}`;
/**
 * Core: the Console routes of the shell. The path names the Workspace, and
 * core refuses one of which the user is not a member.
 */
const fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
  const url = urlOf(input);
  const workspaceId = /^\/apps\/v1\/workspaces\/([^/]+)/.exec(
    url.pathname,
  )?.[1];
  if (!auth.organizations.some(({ id }) => id === workspaceId))
    return json(404, {
      error: { code: "NOT_FOUND", message: "Workspace not found." },
    });
  const inWorkspace = projects[workspaceId ?? ""] ?? [];
  if (init?.method === "POST" && url.pathname === projectsPath.replace(":workspaceId", workspaceId ?? "")) {
    const live = project("plus", "Acme Plus");
    inWorkspace.push(live);
    return json(200, {
      ...live, clientId: "client-live", clientSecret: "synthetic-live",
      sandbox: { ...live, environment: "sandbox", id: `${live.id}_sandbox`, liveProjectId: live.id,
        slug: "plus-sandbox", clientId: "client-test", clientSecret: "synthetic-test" },
    });
  }
  if (url.pathname === projectsPath.replace(":workspaceId", workspaceId ?? ""))
    return json(
      200,
      inWorkspace.map((live) => ({
        ...live,
        sandbox: { id: `${live.id}_sandbox`, slug: `${live.slug}-sandbox` },
      })),
    );
  const id = /\/projects\/([^/]+)/.exec(url.pathname)?.[1];
  const found = inWorkspace.find((candidate) => candidate.id === id);
  if (!found)
    return json(404, {
      error: { code: "NOT_FOUND", message: "Project not found." },
    });
  if (url.pathname.endsWith("/programs")) return json(200, []);
  if (url.pathname.endsWith("/referral-links")) return json(200, []);
  if (init?.method === "PATCH" && url.pathname.endsWith(`/projects/${found.id}`)) {
    if (blockedSites.delete(found.id))
      return json(409, { error: { code: "CONFLICT", message: "Fix the link destination first.",
        details: [{ path: "url", message: "Program summer: Set a landing page for referral codes." }],
      } });
    const changes = consoleContracts["project.update"].request.parse(requestBody(init));
    if (changes.url !== undefined) found.url = changes.url;
    if (changes.name !== undefined) found.name = changes.name;
    return json(200, found);
  }
  if (url.pathname.endsWith("/secrets"))
    return auth.state.role === "member"
      ? json(403, {
          error: {
            code: "FORBIDDEN",
            message: "Workspace owner or admin required.",
          },
        })
      : json(200, { clientId: "client-a", clientSecret: "secret-a" });
  return json(200, { ...found, counterpartId: `${found.id}_sandbox` });
});

let root: Root | undefined;
let container: HTMLElement | undefined;

/** Opens `path` in the webapp, as a page load does. */
async function open(path: string) {
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [path] }),
  );
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root?.render(<App router={router} />));
  return router;
}

/** Retries `check` until it passes, as the page loads. */
async function waitFor(check: () => void) {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}

const text = () => container?.textContent;
const inputs = () =>
  [...(container?.querySelectorAll("input") ?? [])].map((input) => input.value);
const consoleRequests = () =>
  fetch.mock.calls.map(([input]) => urlOf(input).pathname);

beforeAll(() => {
  // jsdom has no media queries; the sidebar and the theme read them.
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
  // The router scrolls to the top after each navigation.
  window.scrollTo = () => {};
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetch);
  queryClient.clear();
  Object.assign(auth.state, {
    signedIn: true,
    userId: "user-a",
    activeOrganizationId: "ws_a",
    lastActiveOrganizationId: null,
    role: "owner",
  });
  auth.notify();
  blockedSites.clear();
  projects["ws_a"] = [project("acme", "Acme"), project("zeta", "Zeta")];
  projects["ws_b"] = [project("beta", "Beta project")];

  authClient.getSession.mockImplementation(async () => ({
    data: auth.snapshot().data,
    error: null,
  }));
  authClient.organization.list.mockResolvedValue({
    data: auth.organizations,
    error: null,
  });
  authClient.organization.setActive.mockImplementation(
    async ({ organizationId }: { organizationId: string }) => {
      auth.setActive(organizationId);
      return { data: null, error: null };
    },
  );
  authClient.useSession.mockImplementation(() =>
    useSyncExternalStore(auth.subscribe, auth.snapshot),
  );
  authClient.organization.getActiveMemberRole.mockImplementation(({ fetchOptions }: { fetchOptions?: { throw?: boolean } }) => {
    const data = { role: auth.state.role };
    return Promise.resolve(fetchOptions?.throw ? data : { data, error: null });
  });
  authClient.useListOrganizations.mockImplementation(() => ({
    data: auth.organizations,
    isPending: false,
  }));
  authClient.useActiveOrganization.mockImplementation(() => {
    const { data } = useSyncExternalStore(auth.subscribe, auth.snapshot);
    return {
      data: auth.organizations.find(
        ({ id }) => id === data?.session.activeOrganizationId,
      ),
      isPending: false,
      isRefetching: false,
      refetch: () => {},
    };
  });
  authClient.$fetch.mockResolvedValue({ items: [] });
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.unstubAllGlobals();
});

/** jsdom cannot open another page, so the test records it. */
function stubPageLoads(href: string) {
  const assign = vi.fn();
  vi.stubGlobal("location", { href, origin: new URL(href).origin, assign });
  return assign;
}

describe("session guard and bootstrap", () => {
  it("sends a signed-out user to the auth app sign-in with the requested URL", async () => {
    auth.state.signedIn = false;
    auth.notify();
    const beforeLoad = signedInRoute.options.beforeLoad;
    if (!beforeLoad) throw new Error("The signed-in layout has no guard");
    const redirect: unknown = await Promise.resolve(
      beforeLoad({
        context: { queryClient },
        location: {
          href: "/ws_a/prj_acme/referrers?page=2",
          pathname: "/ws_a/prj_acme/referrers",
        },
      } as unknown as Parameters<typeof beforeLoad>[0]),
    ).catch((error: unknown) => error);
    expect(isRedirect(redirect) && redirect.options.href).toBe(
      `http://localhost:3006/sign-in?redirectTo=${encodeURIComponent(
        `${window.location.origin}/ws_a/prj_acme/referrers?page=2`,
      )}`,
    );
  });

  it("opens the last-used Workspace from the root, active before the first Console request", async () => {
    auth.state.activeOrganizationId = null;
    auth.state.lastActiveOrganizationId = "ws_b";
    auth.notify();
    const router = await open("/");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_b/prj_beta/home"),
    );
    expect(authClient.organization.setActive).toHaveBeenCalledWith({
      organizationId: "ws_b",
    });
    const setActiveOrder =
      authClient.organization.setActive.mock.invocationCallOrder[0] ?? 0;
    expect(fetch.mock.invocationCallOrder[0]).toBeGreaterThan(setActiveOrder);
  });

  it("keeps the portal entry independent from a workspace slug or active Project", async () => {
    await open("/ws_a/projects");
    await waitFor(() => expect(container?.querySelector('a[href="/participant-portal"]')).toBeTruthy());
    expect(consoleRequests().filter(path => path.startsWith("/apps/v1/partner/"))).toEqual([]);
  });
  it("stays on the page when another tab makes another Workspace active", async () => {
    const router = await open("/ws_a/projects");
    await waitFor(() => expect(text()).toContain("Zeta"));
    await act(async () => {
      await authClient.organization.setActive({
        organizationId: "ws_b",
      });
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(router.state.location.pathname).toBe("/ws_a/projects");
    expect(text()).toContain("Zeta");
    expect(
      consoleRequests().every((path) =>
        path.startsWith("/apps/v1/workspaces/ws_a/"),
      ),
    ).toBe(true);
  });

  it("show the not-found view for a Workspace the user has left, and request nothing in it", async () => {
    authClient.organization.list.mockResolvedValue({
      data: auth.organizations.filter(({ id }) => id !== "ws_a"),
      error: null,
    });
    await open("/ws_a/prj_acme/home");
    await waitFor(() =>
      expect(text()).toContain("This page could not be found."),
    );
    expect(consoleRequests()).toEqual([]);
    expect(authClient.organization.setActive).not.toHaveBeenCalledWith({
      organizationId: "ws_a",
    });
  });

  it("opens sign-in with the current URL when the session ends elsewhere", async () => {
    await open("/ws_a/projects");
    await waitFor(() => expect(text()).toContain("Zeta"));
    const page = "http://localhost:3000/ws_a/projects";
    const assign = stubPageLoads(page);
    act(() => {
      auth.state.signedIn = false;
      auth.notify();
    });
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        `http://localhost:3006/sign-in?redirectTo=${encodeURIComponent(page)}`,
      ),
    );
  });

  it("loads the root again when another user of the same Workspace signs in", async () => {
    await open("/ws_a/projects");
    await waitFor(() => expect(text()).toContain("Zeta"));
    const assign = stubPageLoads("http://localhost:3000/ws_a/projects");
    act(() => {
      auth.state.userId = "user-b";
      auth.notify();
    });
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(assign).toHaveBeenCalledOnce();
  });
});

describe("Console root", () => {
  it("opens the Home of the default Project of the last-used Workspace", async () => {
    const router = await open("/");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_a/prj_acme/home"),
    );
  });

  it("opens the first Workspace when the last-used one is gone", async () => {
    auth.state.activeOrganizationId = "workspace-gone";
    auth.state.lastActiveOrganizationId = "workspace-gone";
    auth.notify();
    const router = await open("/");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_a/prj_acme/home"),
    );
  });

  it("opens the Projects page of a Workspace without a Project", async () => {
    projects["ws_a"] = [];
    const router = await open("/");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_a/projects"),
    );
    await waitFor(() => expect(text()).toContain("Set up your first Project"));
  });

  it("opens the no-Workspace page for a user without a Workspace", async () => {
    authClient.organization.list.mockResolvedValue({ data: [], error: null });
    const router = await open("/");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/no-workspace"),
    );
    await waitFor(() =>
      expect(text()).toContain("Create personal Workspace"),
    );
    expect(consoleRequests()).toEqual([]);
  });

  it("opens the default Project of a Workspace URL", async () => {
    const router = await open("/ws_b");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_b/prj_beta/home"),
    );
  });

  it("opens the Project's Home from a Project URL", async () => {
    const router = await open("/ws_a/prj_acme");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_a/prj_acme/home"),
    );
  });
});

describe("Projects page", () => {
  const button = (label: string, scope: ParentNode = document) => {
    const node = [...scope.querySelectorAll("button")].find(candidate => candidate.textContent.trim() === label);
    if (!node) throw new Error(`Missing button: ${label}`);
    return node;
  };
  const enter = (id: string, value: string) => {
    const field = document.getElementById(id);
    if (!(field instanceof HTMLInputElement)) throw new Error(`Missing input: ${id}`);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const press = async (label: string) => {
    await act(async () => button(label, document.querySelector('[role="dialog"]') ?? document).click());
  };
  function writes(method: string) {
    return fetch.mock.calls.flatMap(([input, init]) => init?.method === method
      ? [{ path: urlOf(input).pathname, body: requestBody(init) }] : []);
  }
  async function beginProject() {
    const router = await open("/ws_a/projects");
    await waitFor(() => expect(text()).toContain("Zeta"));
    await press("Create Project");
    await waitFor(() => expect(document.getElementById("project-name")).not.toBeNull());
    enter("project-name", "Acme Plus");
    return router;
  }

  it("Анкета: back keeps answers, invalid custom provider cannot submit, hostname becomes HTTPS", async () => {
    await beginProject();
    enter("project-url", "shop.test/cart");
    await press("Add details");
    const choose = (id: string) => act(() => document.getElementById(id)!.click());
    choose("goal-referrals");
    choose("goal-affiliates");
    await press("Next");
    choose("app-mobile_app");
    await press("Next");
    choose("provider-other");
    enter("project-provider", "    ");
    await press("Create Project");
    expect(writes("POST")).toEqual([]);
    enter("project-provider", " Local ");
    await press("Back");
    expect((document.getElementById("app-mobile_app") as HTMLInputElement).checked).toBe(true);
    await press("Next");
    await press("Create Project");
    await waitFor(() => expect(writes("POST")).toEqual([{
      path: "/apps/v1/workspaces/ws_a/projects",
      body: { name: "Acme Plus", url: "https://shop.test/cart", onboarding: {
        appType: "mobile_app", useCase: ["referrals", "affiliates"], paymentProvider: "other", otherPaymentProvider: "Local",
      } },
    }]));
  });

  it("keeps the submitted dialog mounted on Escape until creation completes", async () => {
    await beginProject();
    let release!: (response: Response) => void;
    const request = new Promise<Response>(resolve => { release = resolve; });
    fetch.mockImplementationOnce(() => request);
    await press("Create Project");
    await waitFor(() => expect(writes("POST")).toHaveLength(1));
    const dialog = document.querySelector('[role="dialog"]')!;
    act(() => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await waitFor(() => expect(button("Create Project", dialog).disabled).toBe(true));
    expect(document.getElementById("project-name")).not.toBeNull();
    await act(async () => release(json(409, { error: { code: "CONFLICT", message: "Choose another name." } })));
    await waitFor(() => expect(button("Create Project", dialog).disabled).toBe(false));
  });
  it("does not navigate back to a previous workspace when creation finishes after leaving", async () => {
    const router = await beginProject();
    const late = Promise.withResolvers<Response>();
    fetch.mockImplementationOnce(() => late.promise);
    await press("Create Project");
    await waitFor(() => expect(writes("POST")).toHaveLength(1));
    await act(async () => { await router.navigate({ href: "/ws_b/projects" }); });
    await waitFor(() => expect(text()).toContain("Beta project"));
    expect(document.getElementById("project-name")).toBeNull();
    const live = project("plus", "Acme Plus");
    await act(async () => {
      late.resolve(json(200, {
        ...live, clientId: "client-live", clientSecret: "synthetic-live",
        sandbox: { ...live, environment: "sandbox", id: `${live.id}_sandbox`, liveProjectId: live.id,
          slug: "plus-sandbox", clientId: "client-test", clientSecret: "synthetic-test" },
      }));
    });
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(router.state.location.pathname).toBe("/ws_b/projects");
    expect(text()).toContain("Beta project");
  });

  it("Проект без сайта: quick creation sends neither details nor URL", async () => {
    const router = await beginProject();
    const submit = button("Create Project", document.querySelector('[role="dialog"]')!);
    act(() => { submit.click(); submit.click(); });
    await waitFor(() => expect(router.state.location.pathname).toBe("/ws_a/prj_plus/programs"));
    await waitFor(() => expect(writes("POST")).toEqual([{
      path: "/apps/v1/workspaces/ws_a/projects", body: { name: "Acme Plus" },
    }]));
  });

  it("shows only the imported setup answers and hides them after access is revoked", async () => {
    const first = projects["ws_a"]![0]!;
    first.metadata = JSON.stringify({
      refref: { appType: "mobile_app", useCase: "affiliates", paymentProvider: "Local" },
      internal: "not-for-the-page",
    });
    await open("/ws_a/prj_acme/settings/general");
    await waitFor(() => expect(text()).toContain("Mobile app"));
    expect(text()).toContain("Affiliate referrals");
    expect(text()).not.toContain("not-for-the-page");
    projects["ws_a"] = [];
    await act(() => queryClient.invalidateQueries({ queryKey: ["console", "ws_a", "project.get"] }));
    await waitFor(() => expect(text()).not.toContain("Affiliate referrals"));
  });
  it("Снять URL: require confirmation, show an unresolved dependency, retry only on request", async () => {
    blockedSites.add("prj_acme");
    await open("/ws_a/prj_acme/settings/general");
    await waitFor(() => expect(text()).toContain("Remove website"));
    await press("Remove website");
    await press("Keep website");
    expect(writes("PATCH")).toEqual([]);
    await press("Remove website");
    await press("Confirm removal");
    await waitFor(() => expect(text()).toContain("Review link destinations"));
    expect(text()).toContain("Program summer: Set a landing page for referral codes.");
    expect(inputs()).toContain("https://acme.example.test");
    expect(writes("PATCH")).toEqual([{
      path: "/apps/v1/workspaces/ws_a/projects/prj_acme", body: { url: null },
    }]);
    await press("Remove website");
    await press("Confirm removal");
    await waitFor(() => expect(text()).not.toContain("Remove website"));
    await waitFor(() => expect(inputs()).not.toContain("https://acme.example.test"));
  });
  it("keeps local edits on project refresh, revokes stale removal and saves the reviewed URL", async () => {
    await open("/ws_a/prj_acme/settings/general");
    await waitFor(() => expect(inputs()).toContain("https://acme.example.test"));
    const website = document.querySelector<HTMLInputElement>('[aria-label="Project URL"]')!;
    const name = document.querySelector<HTMLInputElement>('[placeholder="Enter project name"]')!;
    act(() => {
      for (const [field, value] of [[name, "A new name"], [website, "draft.test"]] as const) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await press("Remove website");
    projects["ws_a"]![0]!.url = "https://updated.example.test";
    await act(() => queryClient.invalidateQueries({ queryKey: ["console", "ws_a", "project.get"] }));
    await waitFor(() => expect(text()).not.toContain("Confirm removal"));
    expect(website.value).toBe("draft.test");
    expect(name.value).toBe("A new name");
    expect(writes("PATCH")).toEqual([]);
    await act(async () => button("Save", website.form!).click());
    await waitFor(() => expect(website.value).toBe("https://draft.test"));
    expect(name.value).toBe("A new name");
    await act(async () => button("Save", name.form!).click());
    await waitFor(() => expect(writes("PATCH")).toEqual([
      { path: "/apps/v1/workspaces/ws_a/projects/prj_acme", body: { url: "https://draft.test" } },
      { path: "/apps/v1/workspaces/ws_a/projects/prj_acme", body: { name: "A new name" } },
    ]));
  });
  it("lists the Projects of the Workspace of the URL, and an owner can create one", async () => {
    await open("/ws_a/projects");
    await waitFor(() => expect(text()).toContain("Zeta"));
    expect(text()).toContain("https://acme.example.test · acme");
    expect(text()).toContain("Create Project");
    expect(fetch).toHaveBeenCalledWith(
      new URL(`${core}/apps/v1/workspaces/ws_a/projects`),
      expect.objectContaining({ method: "GET", credentials: "include" }),
    );
  });

  it("lists the Projects of another Workspace of the user", async () => {
    await open("/ws_b/projects");
    await waitFor(() => expect(text()).toContain("Beta project"));
    expect(text()).not.toContain("Zeta");
    expect(consoleRequests()).toContain("/apps/v1/workspaces/ws_b/projects");
  });

  it("hides Project creation from a member", async () => {
    auth.state.role = "member";
    await open("/ws_a/projects");
    await waitFor(() => expect(text()).toContain("Zeta"));
    expect(text()).not.toContain("Create Project");
  });
});

describe("Project routes", () => {
  it("show the not-found view for a Project of another Workspace", async () => {
    await open("/ws_a/prj_beta/settings/general");
    await waitFor(() =>
      expect(text()).toContain("This page could not be found."),
    );
    expect(authClient.organization.setActive).not.toHaveBeenCalled();
    expect(auth.state.activeOrganizationId).toBe("ws_a");
  });

  it("show the not-found view for a Project slug instead of its ID", async () => {
    await open("/ws_a/acme/home");
    await waitFor(() =>
      expect(text()).toContain("This page could not be found."),
    );
    expect(consoleRequests()).toContain(
      "/apps/v1/workspaces/ws_a/projects/acme",
    );
  });

  it("show the Project name, URL, and referral events in the general settings", async () => {
    await open("/ws_a/prj_acme/settings/general");
    await waitFor(() =>
      expect(inputs().slice(0, 2)).toEqual([
        "Acme",
        "https://acme.example.test",
      ]),
    );
    expect(
      [
        ...(container?.querySelectorAll(
          "[role='checkbox'][aria-checked='true']",
        ) ?? []),
      ].map((box) => box.getAttribute("aria-label")),
    ).toEqual(["signup", "purchase"]);
  });

  it("show the Project secrets to an owner", async () => {
    await open("/ws_a/prj_acme/settings/secrets");
    await waitFor(() => expect(text()).toContain("client-a"));
    expect(text()).not.toContain("secret-a");
    expect(inputs()).not.toContain("secret-a");
    const reveal = document.querySelector<HTMLButtonElement>('button[aria-label="Reveal Client secret"]');
    act(() => reveal!.click());
    expect(text()).toContain("secret-a");
  });

  it("a fresh membership check supersedes cached admin access before loading Project secrets", async () => {
    queryClient.setQueryData(["workspace-role", "ws_a"], { role: "owner" });
    auth.state.role = "member";
    await open("/ws_a/prj_acme/settings/secrets");
    await waitFor(() =>
      expect(text()).toContain(
        "Only a Workspace owner or admin can view Project credentials.",
      ),
    );
    expect(consoleRequests()).toContain(
      "/apps/v1/workspaces/ws_a/projects/prj_acme",
    );
    expect(consoleRequests()).not.toContain(
      "/apps/v1/workspaces/ws_a/projects/prj_acme/secrets",
    );
  });
});

describe("Workspace without a Project", () => {
  it("tells a member who can create a Project", async () => {
    projects["ws_a"] = [];
    auth.state.role = "member";
    const router = await open("/ws_a");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/ws_a/projects"),
    );
    await waitFor(() =>
      expect(text()).toContain(
        "Only a Workspace owner or admin can create one.",
      ),
    );
    expect(text()).not.toContain("Create Project");
  });
});

describe("Workspace API keys", () => {
  it("list the keys of the Workspace of the URL for an owner", async () => {
    await open("/ws_a/settings/api-keys");
    await waitFor(() => expect(text()).toContain("No API keys yet"));
    expect(authClient.$fetch).toHaveBeenCalledWith("/refref/api-keys", {
      query: { organizationId: "ws_a" },
      throw: true,
    });
  });

  it("Ключи по средам: shows project and program grants instead of missing native permissions", async () => {
    const key = { permissions: null, createdAt: at, expiresAt: null, lastRequest: null };
    authClient.$fetch.mockResolvedValue({ items: [
      { ...key, id: "one", name: "Registration", configId: "sandbox", start: "rr_sandbox_ab",
        partnerGrant: { workspaceId: "ws_a", environment: "sandbox", projectId: "prj_test", programId: null, actions: ["classic"] } },
      { ...key, id: "two", name: "Checkout", configId: "live", start: "rr_live_ab",
        partnerGrant: { workspaceId: "ws_a", environment: "live", projectId: "prj_acme", programId: "frozen-01", actions: ["resolve", "purchase"] } },
    ] });
    await open("/ws_a/settings/api-keys");
    await waitFor(() => expect(text()).toContain("Registration"));
    expect(text()).toContain("classic · Project prj_test");
    expect(text()).toContain("resolve, purchase · Project prj_acme · Program frozen-01");
    expect(text()).not.toContain("No permissions");
  });

  it("are not listed for a member", async () => {
    auth.state.role = "member";
    await open("/ws_a/settings/api-keys");
    await waitFor(() =>
      expect(text()).toContain(
        "Only a Workspace owner or admin can manage API keys",
      ),
    );
    expect(authClient.$fetch).not.toHaveBeenCalled();
  });
});

describe("Workspace URL", () => {
  it("makes the Workspace of the URL the last-used one", async () => {
    await open("/ws_b/prj_beta/home");
    await waitFor(() =>
      expect(authClient.organization.setActive).toHaveBeenCalledWith({
        organizationId: "ws_b",
      }),
    );
    expect(auth.state.lastActiveOrganizationId).toBe("ws_b");
  });

  it("does not set the Workspace active again when it is the last-used one", async () => {
    await open("/ws_a/prj_acme/home");
    await waitFor(() => expect(consoleRequests().length).toBeGreaterThan(0));
    expect(authClient.organization.setActive).not.toHaveBeenCalled();
  });

  it("show the Workspace API keys of the URL's Workspace after setting it active", async () => {
    await open("/ws_b/settings/api-keys");
    await waitFor(() =>
      expect(authClient.$fetch).toHaveBeenCalledWith("/refref/api-keys", {
        query: { organizationId: "ws_b" },
        throw: true,
      }),
    );
  });

  it.each([
    "/ws_zeta",
    "/ws_zeta/prj_acme/home",
    "/ws_zeta/settings/members",
    // A Workspace slug names no Workspace in a URL.
    "/alpha",
    "/alpha/settings/members",
  ])(
    "show the not-found view for the unknown Workspace ID of %s",
    async (path) => {
      await open(path);
      await waitFor(() =>
        expect(text()).toContain("This page could not be found."),
      );
      expect(consoleRequests()).toEqual([]);
      expect(authClient.organization.setActive).not.toHaveBeenCalled();
    },
  );

  it("opens a Workspace made after the page loaded", async () => {
    const before = [...auth.organizations];
    auth.organizations.push({
      id: "ws_c",
      name: "Gamma",
      slug: "gamma",
      logo: null,
      createdAt: 0,
    });
    try {
      authClient.organization.list
        .mockResolvedValueOnce({ data: before, error: null })
        .mockResolvedValue({ data: auth.organizations, error: null });
      projects["ws_c"] = [project("gamma", "Gamma project")];
      const router = await open("/ws_c");
      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/ws_c/prj_gamma/home"),
      );
      expect(authClient.organization.list).toHaveBeenCalledTimes(2);
    } finally {
      auth.organizations.splice(before.length);
    }
  });
});

describe("settings", () => {
  it("accountWithoutWorkspace: Profile has a portal return and no merchant navigation", async () => {
    authClient.organization.list.mockResolvedValue({ data: [], error: null });
    const router = await open("/settings");
    await waitFor(() => expect(text()).toContain("Profile cards"));
    expect(router.state.location.pathname).toBe("/settings/account/profile");
    expect(container?.querySelector('a[href="/participant-portal"]')?.textContent).toContain("Back to partner portal");
    expect(container?.querySelector('a[href$="/settings/members"]')).toBeNull();
    expect(container?.querySelector('a[href$="/settings/api-keys"]')).toBeNull();
    expect(consoleRequests()).toEqual([]);
    expect(authClient.organization.setActive).not.toHaveBeenCalled();
    const assign = stubPageLoads("http://localhost:3000/settings/account/profile");
    await act(async () => { auth.state.userId = "other"; auth.notify(); });
    expect(text()).not.toContain("Profile cards");
    expect(assign).toHaveBeenCalledWith("/");
  });
  it("opens the profile from /settings", async () => {
    const router = await open("/settings");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/account/profile"),
    );
    await waitFor(() => expect(text()).toContain("Profile cards"));
  });

  it("does not offer a password form or promise a social provider on a magic-link-only installation", async () => {
    const { config } = await import("./lib/config");
    const original = config.signInMethods;
    authClient.organization.list.mockResolvedValue({ data: [], error: null });
    try {
      config.signInMethods = { ...original, password: false, magicLink: true, google: false };
      await open("/settings/account/security");
      await waitFor(() => expect(text()).toContain("Password sign-in is disabled"));
      expect(text()).not.toContain("social account");
      expect(container?.querySelector('input[type="password"]')).toBeNull();
      expect(consoleRequests()).toEqual([]);
    } finally {
      config.signInMethods = original;
    }
  });
});

it("normalizes a bare website at the product step and blocks a blank provider even on direct submit", async () => {
  expect(projectWebsite("example.test")).toBe("https://example.test");
  await open("/ws_a/projects");
  const click = async (label: string) => {
    const scope = document.querySelector('[role="dialog"]') ?? document;
    await act(async () => [...scope.querySelectorAll("button")].find(b => b.textContent.trim() === label)!.click());
  };
  const fill = (id: string, value: string) => act(() => {
    const input = document.getElementById(id)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await waitFor(() => expect(text()).toContain("Zeta"));
  await click("Create Project");
  await waitFor(() => expect(document.getElementById("project-name")).not.toBeNull());
  fill("project-name", "Shop");
  fill("project-url", "example.test");
  await click("Add details");
  act(() => document.getElementById("goal-referrals")!.click());
  await click("Next");
  act(() => document.getElementById("app-saas")!.click());
  await click("Next");
  act(() => document.getElementById("provider-other")!.click());
  fill("project-provider", "   ");
  const form = document.getElementById("project-provider")!.closest("form")!;
  expect(form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(true);
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  fill("project-provider", "Unselected service");
  act(() => document.getElementById("provider-stripe")!.click());
  await click("Create Project");
  await waitFor(() => expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
  const post = fetch.mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(requestBody(post[1])).toEqual({ name: "Shop", url: "https://example.test",
    onboarding: { appType: "saas", useCase: ["referrals"], paymentProvider: "stripe" } });
});

it("isolates pending project reads across workspace navigation, even after the earlier reply arrives", async () => {
  const router = await open("/ws_a/projects");
  await waitFor(() => expect(text()).toContain("Zeta"));
  const late = Promise.withResolvers<Response>();
  fetch.mockImplementationOnce(() => late.promise);
  const refresh = queryClient.invalidateQueries({ queryKey: ["console", "ws_a", "project.getAll"] });
  await waitFor(() => expect(consoleRequests().filter(path => path === "/apps/v1/workspaces/ws_a/projects")).toHaveLength(2));
  await act(async () => { await router.navigate({ href: "/ws_b/projects" }); });
  await waitFor(() => expect(text()).toContain("Beta project"));
  expect(text()).not.toContain("Zeta");
  await act(async () => {
    late.resolve(json(200, [{ ...project("late", "Private late result"), sandbox: { id: "test", slug: "test" } }]));
    await refresh;
  });
  expect(text()).not.toMatch(/Private late result|Zeta/);
  const cached = JSON.stringify(queryClient.getQueriesData({ queryKey: ["console", "ws_b"] }));
  expect(cached).toContain("Beta project");
  expect(cached).not.toMatch(/Private late result|Zeta/);
});

it("retains dirty form controls for the same refreshing session, never on a same-person login after logout", async () => {
  await open("/ws_a/prj_acme/settings/general");
  await waitFor(() => expect(inputs()).toContain("https://acme.example.test"));
  const input = [...container!.querySelectorAll("input")].find(el => el.value === "https://acme.example.test")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "https://private-draft.test");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (const refreshing of [true, false]) {
    act(() => auth.notify(refreshing));
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe("https://private-draft.test");
    expect(text()).toContain("Remove website");
  }
  stubPageLoads("http://localhost:3000/ws_a/prj_acme/settings/general");
  projects["ws_a"] = [];
  act(() => { auth.state.signedIn = false; auth.notify(); });
  expect(input.isConnected).toBe(false);
  expect(queryClient.getQueriesData({ queryKey: ["console"] })).toEqual([]);
  await act(async () => { auth.state.signedIn = true; auth.notify(); });
  expect(inputs()).not.toContain("https://private-draft.test");
  expect(inputs()).not.toContain("https://acme.example.test");
});

it("resolves one suspended first read through the Console provider without a lower boundary", async () => {
  const rows = Promise.withResolvers<string>();
  let loads = 0;
  function Referrals() {
    const query = useSuspenseQuery({ queryKey: ["referrals"], queryFn: () => { loads++; return rows.promise; } });
    return <p>{query.data}</p>;
  }
  const router = createRouter({ routeTree: createRootRoute({ component: Referrals }),
    history: createMemoryHistory({ initialEntries: ["/"] }) });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root?.render(<App router={router as unknown as Parameters<typeof App>[0]["router"]} />));
  await waitFor(() => expect(loads).toBe(1));
  await act(async () => rows.resolve("Loaded referral data"));
  await waitFor(() => expect(text()).toContain("Loaded referral data"));
  expect(loads).toBe(1);
});

it("conceals the unpublished admission draft during revalidation and recovery, then drops it on every scope change", async () => {
  const product = "/prj_acme/partners/";
  projects["ws_b"] = [{ ...project("acme", "Beta shop"), workspaceId: "ws_b" }];
  let fail = false;
  vi.stubGlobal("fetch", async (input: URL | RequestInfo, init?: RequestInit) => {
    const path = urlOf(input).pathname;
    const match = /workspaces\/([^/]+)\/projects\/prj_acme\/partner\/programs\/([^/]+)\/settings$/.exec(path);
    if (!match) return path.includes("/partner/")
      ? json(404, { error: { code: "NOT_FOUND", message: "No matching record" } }) : fetch(input, init);
    if (fail) return json(409, { error: { code: "CONFLICT", message: "Reading a competing edition" } });
    return json(200, {
      programId: match[2], name: "Shop", mode: "classic", version: 1, status: "active",
      startDate: null, endDate: null, current: true, enabled: true, termsId: "terms-1",
      fingerprint: "a".repeat(64), publishedAt: at, economics: { currency: "USD" }, effectiveRules: [],
      body: `Published by ${match[1]} for ${match[2]} to ${auth.state.userId}`,
    });
  });
  const router = await open(`/ws_a${product}tea`);
  const editor = () => document.querySelector<HTMLTextAreaElement>("#partner-body");
  const draft = "Unpublished merchant terms";
  function editDraft() {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), draft);
      editor()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(editor()?.value).toBe(draft);
  }
  await waitFor(() => expect(editor()?.value).toBe("Published by ws_a for tea to user-a"));
  editDraft();
  act(() => auth.notify(true));
  expect(editor()).toBeNull();
  expect(text()).not.toContain(draft);
  act(() => auth.notify());
  await waitFor(() => expect(editor()?.value).toBe(draft));
  fail = true;
  await act(async () => queryClient.invalidateQueries({ queryKey: ["console", "ws_a", "partner.settings"] }));
  await waitFor(() => expect(text()).toContain("Could not verify the program settings"));
  expect(editor()).toBeNull();
  expect(text()).not.toContain(draft);
  fail = false;
  await act(async () => {
    const alert = [...document.querySelectorAll('[role="alert"]')].find(node => node.textContent.includes("Could not verify"));
    alert!.querySelector("button")!.click();
  });
  await waitFor(() => expect(editor()?.value).toBe(draft));
  for (const workspace of ["ws_a", "ws_b"]) {
    await act(async () => { await router.navigate({ href: `/${workspace}${product}coffee` }); });
    await waitFor(() => expect(editor()?.value).toBe(`Published by ${workspace} for coffee to user-a`));
    editDraft();
  }
  const assign = stubPageLoads("http://localhost:3000/ws_b/prj_acme/partners/coffee");
  act(() => { auth.state.userId = "user-b"; auth.notify(); });
  expect(editor()).toBeNull();
  expect(assign).toHaveBeenCalledWith("/");
  act(() => root!.unmount());
  container!.remove();
  expect(queryClient.getQueriesData({ queryKey: ["console", "ws_b", "partner.settings"] })).toEqual([]);
  await open(`/ws_b${product}coffee`);
  await waitFor(() => expect(editor()?.value).toBe("Published by ws_b for coffee to user-b"));
});
