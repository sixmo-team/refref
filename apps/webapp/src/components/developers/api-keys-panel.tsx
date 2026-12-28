import { useMemo, useState } from "react";
import {
  useMutation,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTable } from "@tanstack/react-table";
import { KeyRound, Plus } from "lucide-react";
import { apiKeyInventory } from "@refref/types";
import { toast } from "@refref/ui/components/toast";
import { ColumnPicker } from "@refref/ui/components/column-picker";
import { gridColumns } from "@refref/ui/components/columns";
import { DataPanel } from "@refref/ui/components/data-panel";
import { EmptyState } from "@refref/ui/components/empty-state";
import {
  DataGrid,
  DataGridContainer,
  dataGridFeatures,
} from "@refref/ui/components/reui/data-grid/data-grid";
import { DataGridTable } from "@refref/ui/components/reui/data-grid/data-grid-table";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@refref/ui/components/ui/alert-dialog";
import { Button } from "@refref/ui/components/ui/button";
import { useColumnVisibility } from "@refref/ui/hooks/use-column-visibility";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { formatDay } from "@refref/ui/lib/format";
import { authClient } from "../../lib/auth-client";
import { useWorkspaceId } from "../../lib/console";
import {
  CreateApiKeyDialog,
  describeKeyAccess,
  environmentLabels,
} from "./create-api-key-dialog";

async function listKeys(workspaceId: string, before?: string) {
  return apiKeyInventory.parse(
    await authClient.$fetch("/refref/api-keys", {
      query: { organizationId: workspaceId, ...(before && { before }) },
      throw: true,
    }),
  );
}
type ApiKey = Awaited<ReturnType<typeof listKeys>>["items"][number];

const column = gridColumns<ApiKey>();
const noKeys: ApiKey[] = [];

/**
 * The Workspace API keys, on the Developers page and on the Workspace
 * settings page: a list with a create dialog and a revoke confirmation. A
 * key belongs to the Workspace and to one environment.
 */
export function ApiKeysPanel() {
  const workspaceId = useWorkspaceId();
  const isAdmin = useIsWorkspaceAdmin();
  if (isAdmin === false)
    return (
      <EmptyState
        icon={<KeyRound />}
        title="Only a Workspace owner or admin can manage API keys"
        description="Ask an owner or admin to create a key for your server."
      />
    );
  if (!workspaceId || !isAdmin) return null;
  return <WorkspaceKeys key={workspaceId} workspaceId={workspaceId} />;
}

function WorkspaceKeys({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const queryKey = ["workspace-api-keys", workspaceId];
  const keys = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => listKeys(workspaceId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    gcTime: 0,
  });
  const rows = useMemo(
    () => keys.data?.pages.flatMap((page) => page.items) ?? noKeys,
    [keys.data],
  );
  const refresh = () => void queryClient.invalidateQueries({ queryKey });
  const mutationKey = ["revoke-api-key", workspaceId];
  const revoke = useMutation({
    mutationKey,
    // Better Auth finds a key through its configuration (its environment).
    mutationFn: (key: ApiKey) =>
      authClient.apiKey.delete({
        keyId: key.id,
        configId: key.configId,
        fetchOptions: { throw: true },
      }),
    onSuccess: () => {
      toast.success("API key revoked");
      refresh();
      setRevoking(null);
    },
    onError: (error) => toast.error(error.message || "The key was not revoked"),
  });

  const columns = useMemo(
    () => [
      {
        ...column.text("name", "Name", (key) => ({
          primary: key.name || "Unnamed key",
          secondary: key.expiresAt
            ? `Expires ${formatDay(key.expiresAt)}`
            : "Never expires",
          strong: true,
        })),
        enableHiding: false,
      },
      column.text("environment", "Environment", (key) => ({
        primary: (
          <span className="rounded border px-1.5 py-px text-[11px] font-normal">
            {key.configId === "sandbox"
              ? environmentLabels.sandbox
              : environmentLabels.live}
          </span>
        ),
      })),
      column.text("access", "Access", (key) => ({
        primary: (
          <span className="block max-w-sm whitespace-normal break-words text-muted-foreground text-xs font-normal">
            {describeKeyAccess(key.permissions, key.partnerGrant)}
          </span>
        ),
      })),
      column.text("key", "Key", (key) => ({
        primary: (
          <span className="text-muted-foreground font-mono text-xs font-normal">
            {key.start ?? ""}••••••
          </span>
        ),
      })),
      column.time("created", "Created", (key) => key.createdAt),
      column.time("used", "Last used", (key) => key.lastRequest),
      column.text(
        "revoke",
        "",
        (key) => ({
          align: "end",
          primary: (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-[13px]"
              aria-label={`Revoke ${key.name || "unnamed key"}`}
              onClick={() => setRevoking(key)}
            >
              Revoke
            </Button>
          ),
        }),
        { align: "end" },
      ),
    ],
    [],
  );
  const columnView = useColumnVisibility("developers.apiKeys");
  const table = useTable({
    features: dataGridFeatures,
    columns,
    data: rows,
    state: { columnVisibility: columnView.columnVisibility },
    onColumnVisibilityChange: columnView.onColumnVisibilityChange,
    getRowId: (key) => key.id,
    manualPagination: true,
  });

  const accessDenied = keys.error && "status" in keys.error &&
    (keys.error.status === 401 || keys.error.status === 403);
  const loadError = (
    <div role="alert" className="p-3 text-[13px]">
      Could not load API keys. Check your Workspace access.
      <Button variant="ghost" onClick={() => void keys.refetch()}>Retry</Button>
    </div>
  );
  // Revoked access unmounts the one-time secret. A transient refresh
  // failure must not discard the only copy before the operator saves it.
  if (accessDenied) return loadError;
  const createButton = (
    <Button size="sm" className="h-7" onClick={() => setCreating(true)}>
      <Plus /> Create key
    </Button>
  );

  return (
    <>
      {keys.error ? loadError : keys.data && rows.length === 0 ? (
        <EmptyState
          icon={<KeyRound />}
          title="No API keys yet"
          description="Your server sends events with a Workspace API key. Start with a Sandbox key."
          action={createButton}
        />
      ) : (
        <DataPanel
          title="Workspace API keys"
          description="A Live key reaches the Live Projects of the Workspace; a Sandbox key, the Sandbox Projects."
          actions={
            <>
              <ColumnPicker
                table={table}
                isDefault={columnView.isDefault}
                onReset={columnView.reset}
              />
              {createButton}
            </>
          }
        >
          <DataGrid
            table={table}
            recordCount={rows.length}
            isLoading={keys.isLoading}
            loadingMessage="Loading API keys…"
            tableLayout={{ width: "auto", headerBorder: true, rowBorder: true }}
            tableClassNames={{ base: "text-[13px]" }}
          >
            <DataGridContainer>
              <DataGridTable />
            </DataGridContainer>
          </DataGrid>
          {keys.hasNextPage && (
            <Button
              variant="ghost"
              disabled={keys.isFetching}
              onClick={() => void keys.fetchNextPage()}
            >
              Load more API keys
            </Button>
          )}
        </DataPanel>
      )}

      {creating && (
        <CreateApiKeyDialog
          workspaceId={workspaceId}
          onCreated={refresh}
          onClose={() => setCreating(false)}
        />
      )}

      <AlertDialog
        open={!keys.error && revoking !== null}
        onOpenChange={(open) => !open && !queryClient.isMutating({ mutationKey }) && setRevoking(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Revoke {revoking?.name || "this key"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Requests with this key fail at once. You cannot undo a revoke;
              create a new key to restore access.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              variant="secondary"
              onClick={() => setRevoking(null)}
              disabled={revoke.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={revoke.isPending}
              onClick={() => {
                if (revoking && !queryClient.isMutating({ mutationKey })) revoke.mutate(revoking);
              }}
            >
              Revoke key
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
