import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import type { apiKeyIssueBase, partnerKeyRequest } from "@refref/api-contracts/v1";
import type { ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { z } from "zod";
import { Button } from "@refref/ui/components/ui/button";
import { Input } from "@refref/ui/components/ui/input";
import { Label } from "@refref/ui/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@refref/ui/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@refref/ui/components/ui/select";
import { toast } from "@refref/ui/components/toast";
import { SecretDialog } from "../secret-dialog";
import { Checkbox } from "@refref/ui/components/ui/checkbox";
import {
  RadioGroup,
  RadioGroupItem,
} from "@refref/ui/components/ui/radio-group";
import {
  allProjects,
  apiKeyActions,
  apiKeyPresetPermissions,
  apiKeyPresets,
  apiKeyProjectsField,
  apiKeyResources,
  maxApiKeyNameLength,
  projectEnvironments,
  type ApiKeyPreset,
  type ApiKeyResource,
  type PartnerAction,
  type PartnerGrant,
  type ProjectEnvironment,
} from "@refref/types";
import { authClient } from "../../lib/auth-client";
import { useConsoleQuery } from "../../lib/console";

/** The Console name of each API key environment. */
export const environmentLabels: Record<ProjectEnvironment, string> = {
  live: "Live",
  sandbox: "Sandbox",
};

const presets = [...apiKeyPresets, "classic", "partner"] as const;
type Preset = (typeof presets)[number];
type KeyRequest = z.infer<typeof partnerKeyRequest> | (z.infer<typeof apiKeyIssueBase> & {
  preset: ApiKeyPreset;
  permissions?: Record<string, string[]>;
  projectIds?: string[];
});

const presetLabels: Record<Preset, string> = {
  integration: "Integration",
  read_only: "Read-only",
  full_access: "Full access",
  custom: "Custom",
  classic: "Partner classic",
  partner: "Partner program",
};
const presetHelp: Record<Preset, string> = {
  integration:
    "For your app backend: send Events, identify, enroll participants, read Programs and Rewards, record fulfillment, and manage webhooks.",
  read_only:
    "Reads Programs, participants, referrals, Rewards, and webhooks. Changes nothing.",
  full_access: "Every native API operation, including Program changes and Reward voids.",
  custom: "Choose each native API permission.",
  classic: "Classic signup, V1 purchases and program reads for one project.",
  partner: "Choose actions for one program. Use separate resolve and purchase keys for frozen checkout.",
};

// The catalog reports public enrollment, not financial review or historical
// orders. Core checks those and the separate offer and adjustment admissions.
function programActions(program: ConsoleResponse<"partner.list">[number]): PartnerAction[] {
  const active = program.status === "active";
  const actions: PartnerAction[] = [];
  if (program.mode === "frozen") {
    if (active) actions.push("resolve");
    actions.push("purchase");
  }
  if (program.mode === "offer") {
    if (active) actions.push("offer:resolve", "reserve");
    actions.push("bind", "settle", "release");
  } else if (active && (program.enabled || program.mode === "classic")) {
    actions.push("landing:read");
  }
  actions.push("adjust");
  return actions;
}

const standaloneActions: readonly PartnerAction[] = ["adjust", "landing:read"];

export function describeKeyAccess(
  permissions: Record<string, string[]> | null | undefined,
  partner?: Pick<PartnerGrant, "projectId" | "actions"> & { programId?: string | null },
): string {
  if (partner) {
    const { actions, projectId, programId } = partner;
    return `Partner: ${actions.join(", ")} · Project ${projectId}${programId ? ` · Program ${programId}` : ""}`;
  }
  const { [apiKeyProjectsField]: projects, ...rest } = permissions ?? {};
  if (!projects || projects.length === 0)
    return "No permissions: create a new key";
  const same = (preset: Exclude<ApiKeyPreset, "custom">) => {
    const expected = apiKeyPresetPermissions[preset];
    return apiKeyResources.every(
      (resource) =>
        [...(rest[resource] ?? [])].sort().join() ===
        [...(expected[resource] ?? [])].sort().join(),
    );
  };
  const preset =
    (["integration", "read_only", "full_access"] as const).find(same) ??
    "custom";
  return `${presetLabels[preset]} · ${
    projects.includes(allProjects)
      ? "all projects"
      : `${projects.length} ${projects.length === 1 ? "project" : "projects"}`
  }`;
}

const resourceLabels: Record<ApiKeyResource, string> = {
  intake: "Intake",
  participants: "Participants",
  programs: "Programs",
  referrals: "Referrals and Events",
  rewards: "Rewards",
  webhooks: "Webhooks",
};

/** The expiry choices in their order, in seconds; "0" never expires. */
const expiryOptions = [
  ["2592000", "30 days"],
  ["7776000", "90 days"],
  ["15552000", "180 days"],
  ["31536000", "1 year"],
  ["63072000", "2 years"],
  ["0", "Never"],
] as const;
const expiryLabels = Object.fromEntries(expiryOptions);

interface CreateApiKeyDialogProps {
  workspaceId: string;
  onCreated: () => void;
  onClose: () => void;
}

/**
 * Creates a Workspace API key through core, which sets its permissions and
 * Projects, and shows the secret once.
 */
export function CreateApiKeyDialog({
  workspaceId,
  onCreated,
  onClose,
}: CreateApiKeyDialogProps) {
  const userId = useRouteContext({ from: "/_app", select: context => context.userId });
  const [name, setName] = useState("");
  const [environment, setEnvironment] = useState<ProjectEnvironment>("live");
  const [expiresIn, setExpiresIn] = useState("7776000");
  const [preset, setPreset] = useState<Preset>("integration");
  const [custom, setCustom] = useState<Record<string, string[]>>({});
  const [allNativeProjects, setAllNativeProjects] = useState(true);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [projectId, setProjectId] = useState("");
  const [programId, setProgramId] = useState("");
  const [actions, setActions] = useState<PartnerAction[]>([]);
  const [created, setCreated] = useState<{ key: string; access: string } | null>(null);
  const partner = preset === "classic" || preset === "partner";

  const changeProject = (id: string) => {
    setProjectId(id);
    setProgramId("");
    setActions([]);
  };

  // A Live Project and its Sandbox have one name; the key names the Project
  // of its environment.
  const projects = useConsoleQuery("project.getAll", {}, undefined, {
    enabled: !created, expectedUserId: userId,
  });
  const environmentProjects = (projects.isError ? [] : projects.data ?? []).map((project) => ({
    id: environment === "live" ? project.id : project.sandbox.id,
    name: project.name,
  })).filter(project => project.id !== allProjects);
  const selectedProject = environmentProjects.find(project => project.id === projectId);
  const policy = useConsoleQuery("project.get", {}, selectedProject?.id, {
    enabled: !created && partner && !!selectedProject, expectedUserId: userId, staleTime: 0,
  });
  const admitted = policy.isSuccess && policy.data.partnerPrograms === true &&
    policy.data.workspaceId === workspaceId && policy.data.id === selectedProject?.id && policy.data.environment === environment;
  const programs = useConsoleQuery("partner.list", {}, selectedProject?.id, {
    enabled: !created && preset === "partner" && admitted,
    expectedUserId: userId, staleTime: 0,
  });
  const catalog = programs.isError ? [] : programs.data ?? [];
  const program = catalog.find(item => item.programId === programId && item.programId !== allProjects);
  const choices = program ? programActions(program) : [];
  const standalone = actions.some(action => standaloneActions.includes(action));
  const missingScope = partner && (!admitted || policy.isFetching || (preset === "partner" && (
    programs.isFetching || !program || !actions.length || actions.some(action => !choices.includes(action))
  )));

  const client = useQueryClient();
  const mutationKey = ["issue-api-key", workspaceId, userId];
  const createKeyMutation = useMutation({
    mutationKey,
    mutationFn: async (body: KeyRequest) => {
      const { key } = z.object({ key: z.string() }).parse(
        await authClient.$fetch("/refref/api-keys", {
          method: "POST",
          throw: true,
          body,
        }),
      );
      // Never retain the one-time secret in the QueryClient mutation cache.
      const environment = environmentLabels[body.configId];
      const access = body.preset === "partner"
        ? `${environment} · ${describeKeyAccess(null, body)}`
        : `${presetLabels[body.preset]} access to ${body.projectIds
          ? `${body.projectIds.length} ${environment} ${body.projectIds.length === 1 ? "project" : "projects"}`
          : `all ${environment} projects of the workspace, also new ones`}`;
      setCreated({ key, access });
    },
    onSuccess: () => {
      toast.success("API key created successfully");
      onCreated();
    },
    onError: (error) => {
      toast.error(error.message || "Failed to create API key");
    },
  });

  const handleCreate = () => {
    // A second activation can precede React's render of the pending state.
    if (missingScope || client.isMutating({ mutationKey })) return;
    if (!name.trim() || name.trim().length > maxApiKeyNameLength) {
      toast.error(`Enter a key name of 1–${maxApiKeyNameLength} characters`);
      return;
    }
    const base = {
      name: name.trim(), configId: environment, organizationId: workspaceId,
      ...(expiresIn !== "0" && { expiresIn: Number(expiresIn) }),
    };
    if (partner) {
      createKeyMutation.mutate({
        ...base, preset: "partner", projectId,
        actions: preset === "classic" ? ["classic"] : actions,
        ...(preset === "partner" && { programId }),
      });
      return;
    }
    if (!allNativeProjects && (projectIds.length === 0 || projectIds.length > 200)) {
      toast.error("Choose 1–200 projects");
      return;
    }
    if (
      preset === "custom" &&
      Object.values(custom).every((actions) => actions.length === 0)
    ) {
      toast.error("Choose at least one permission");
      return;
    }

    createKeyMutation.mutate({
      ...base, preset,
      ...(preset === "custom" && { permissions: custom }),
      ...(!allNativeProjects && { projectIds }),
    });
  };

  // After the creation, the key shows once; only Done closes the dialog.
  if (created) {
    return (
      <SecretDialog
        secret={created.key}
        title="Save your API key"
        description={`Copy this key now: it does not show again. ${created.access}. Use it only on your server.`}
        label="API key"
        onClose={onClose}
      />
    );
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !client.isMutating({ mutationKey })) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!createKeyMutation.isPending}>
        <DialogHeader>
          <DialogTitle>Create API key</DialogTitle>
          <DialogDescription>
            A secret key that your server uses to call the RefRef API. Give it
            only the permissions and projects that it needs, and never put it in
            browser or mobile code.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4" inert={createKeyMutation.isPending}>
          <div className="space-y-2">
            <Label htmlFor="name">Name *</Label>
            <Input
              id="name"
              maxLength={maxApiKeyNameLength}
              placeholder="e.g., Production API Key"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Helps you recognize the key later
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="environment">Environment</Label>
            <Select
              value={environment}
              onValueChange={(value) => {
                setEnvironment(
                  projectEnvironments.find((option) => option === value) ??
                    "live",
                );
                setProjectIds([]);
                changeProject("");
              }}
              items={environmentLabels}
            >
              <SelectTrigger id="environment">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projectEnvironments.map((option) => (
                  <SelectItem key={option} value={option}>
                    {environmentLabels[option]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              A key works only with the projects of its environment
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="permissions">Permissions</Label>
            <Select
              value={preset}
              onValueChange={(value) => {
                const next = presets.find(option => option === value);
                if (!next) return;
                setPreset(next);
                changeProject("");
              }}
              items={presetLabels}
            >
              <SelectTrigger id="permissions">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {presets.map((option) => (
                  <SelectItem key={option} value={option}>
                    {presetLabels[option]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {presetHelp[preset]} {!partner && "Native keys cannot call partner tracking. "}
              No key reaches secrets or members.
            </p>
            {preset === "custom" && (
              <fieldset className="grid gap-1.5 rounded-md border p-3">
                <legend className="sr-only">Custom permissions</legend>
                {apiKeyResources.map((resource) => (
                  <div
                    key={resource}
                    className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]"
                  >
                    <span className="w-40 shrink-0">
                      {resourceLabels[resource]}
                    </span>
                    {(apiKeyActions[resource] as readonly string[]).map(
                      (action) => (
                        <label
                          key={action}
                          className="flex items-center gap-1.5"
                        >
                          <Checkbox
                            aria-label={`${resourceLabels[resource]} ${action}`}
                            checked={
                              custom[resource]?.includes(action) ?? false
                            }
                            onCheckedChange={(checked) =>
                              setCustom((current) => ({
                                ...current,
                                [resource]: checked
                                  ? [...(current[resource] ?? []), action]
                                  : (current[resource] ?? []).filter(
                                      (item) => item !== action,
                                    ),
                              }))
                            }
                          />
                          {action}
                        </label>
                      ),
                    )}
                  </div>
                ))}
              </fieldset>
            )}
          </div>

          {partner ? (
            <div className="space-y-2">
              <Label htmlFor="key-project">Project</Label>
              <select id="key-project" name="projectId" className="h-8 w-full rounded-md border bg-background px-2"
                value={selectedProject?.id ?? ""} onChange={event => changeProject(event.target.value)}>
                <option value="">{projects.isPending ? "Loading projects…" : environmentProjects.length
                  ? "Choose one project" : `No ${environmentLabels[environment]} projects`}</option>
                {environmentProjects.map(({ id, name }) => <option key={id} value={id}>{name} · {id}</option>)}
              </select>
              {projects.isError && <p role="alert">Could not load projects. <Button variant="ghost"
                onClick={() => void projects.refetch()}>Retry</Button></p>}
              {selectedProject && (policy.isError ? <p role="alert">Could not verify project access. <Button variant="ghost"
                onClick={() => void policy.refetch()}>Retry</Button></p> : policy.isFetching
                ? <p role="status">Checking project access…</p>
                : !admitted && <p role="status">Partner access is not enabled for this project in this environment.</p>)}
              {preset === "partner" && admitted && <>
                <Label htmlFor="key-program">Partner program</Label>
                <select id="key-program" name="programId" className="h-8 w-full rounded-md border bg-background px-2"
                  value={program?.programId ?? ""} onChange={event => {
                    setProgramId(event.target.value);
                    setActions([]);
                  }}>
                  <option value="">{programs.isPending ? "Loading programs…" : catalog.length
                    ? "Choose one program" : "No partner programs"}</option>
                  {catalog.map(item => <option key={item.programId} value={item.programId} disabled={item.programId === allProjects}>
                    {item.name} · {item.mode} · {item.status} · {item.programId}
                  </option>)}
                </select>
                {programs.isError && <p role="alert">Could not load partner programs. <Button variant="ghost"
                  onClick={() => void programs.refetch()}>Retry</Button></p>}
                {program && <fieldset className="rounded-md border p-3">
                  <legend className="px-1 text-xs">Program actions</legend>
                  <div className="flex flex-wrap gap-3">
                    {choices.map(action => (
                      <label key={action} className="flex items-center gap-1.5">
                        <Checkbox aria-label={action} checked={actions.includes(action)}
                          disabled={actions.length > 0 && !actions.includes(action) &&
                            (standalone || standaloneActions.includes(action))}
                          onCheckedChange={checked => setActions(current => checked
                            ? [...current, action] : current.filter(item => item !== action))} />
                        {action}
                      </label>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Landing reads and adjustments each need a separate key. Offers, adjustments and frozen
                    checkout require approval. Archived purchases require an existing order or receipt.
                  </p>
                </fieldset>}
              </>}
            </div>
          ) : (
          <div className="space-y-2">
            <Label>Projects</Label>
            <RadioGroup
              value={allNativeProjects ? "all" : "selected"}
              onValueChange={(value) => setAllNativeProjects(value === "all")}
              className="grid gap-1.5"
            >
              <label className="flex items-center gap-2 text-[13px]">
                <RadioGroupItem value="all" aria-label="All projects" />
                All {environmentLabels[environment]} projects, also new ones
              </label>
              <label className="flex items-center gap-2 text-[13px]">
                <RadioGroupItem
                  value="selected"
                  aria-label="Only these projects"
                />
                Only these projects
              </label>
            </RadioGroup>
            {!allNativeProjects && (
              <fieldset className="grid gap-1.5 rounded-md border p-3">
                <legend className="sr-only">Projects of the key</legend>
                {environmentProjects.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    {projects.isPending
                      ? "Loading projects…"
                      : `No ${environmentLabels[environment]} projects.`}
                  </p>
                )}
                {environmentProjects.map((project) => (
                  <label
                    key={project.id}
                    className="flex items-center gap-2 text-[13px]"
                  >
                    <Checkbox
                      aria-label={project.name}
                      checked={projectIds.includes(project.id)}
                      disabled={projectIds.length >= 200 && !projectIds.includes(project.id)}
                      onCheckedChange={(checked) =>
                        setProjectIds((current) =>
                          checked
                            ? [...current, project.id]
                            : current.filter((id) => id !== project.id),
                        )
                      }
                    />
                    {project.name}
                  </label>
                ))}
              </fieldset>
            )}
          </div>
          )}

          <div className="space-y-2">
            <Label htmlFor="expiry">Expiry</Label>
            <Select
              value={expiresIn}
              onValueChange={(value) => {
                if (value !== null) setExpiresIn(value);
              }}
              items={expiryLabels}
            >
              <SelectTrigger id="expiry">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {expiryOptions.map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {expiresIn === "0"
                ? "This key stays valid until you revoke it."
                : "When this key should expire and become invalid"}
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={createKeyMutation.isPending}>
            Cancel
          </Button>
          <Button onClick={handleCreate} disabled={missingScope || createKeyMutation.isPending}>
            {createKeyMutation.isPending ? "Creating…" : "Create key"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
