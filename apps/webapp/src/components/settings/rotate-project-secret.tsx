import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { RotateCw } from "lucide-react";
import { toast } from "@refref/ui/components/toast";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@refref/ui/components/ui/alert-dialog";
import { Button } from "@refref/ui/components/ui/button";
import { useConsoleMutation, useUrlWorkspaceId } from "../../lib/console";
import { SecretDialog } from "../secret-dialog";

/**
 * Rotates the Project client secret (`projectSecrets.rotate`), for an owner
 * or admin. The cut-over is immediate, so a confirmation warns first; the new
 * secret then shows in a dialog that only Done closes.
 */
export function RotateProjectSecret({ projectId, userId, rotating }: {
  projectId: string; userId: string; rotating: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const client = useQueryClient();
  const workspaceId = useUrlWorkspaceId();
  const credentials = { queryKey: ["console", workspaceId, "projectSecrets.get", { projectId }] };
  const mutationKey = ["projectSecrets.rotate", workspaceId, projectId, userId];
  const rotate = useConsoleMutation("projectSecrets.rotate", {
    projectId, expectedUserId: userId, mutationKey,
    // Cancel late reads before writing. Retire the old value even after a
    // network failure: the server may already have switched signing keys.
    onMutate: () => client.cancelQueries(credentials),
    onSettled: () => client.resetQueries(credentials),
    onSuccess: () => setConfirming(false),
    onError: (error) => toast.error(error.message),
  });

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="shrink-0"
        disabled={rotating}
        onClick={() => setConfirming(true)}
      >
        <RotateCw />
        Rotate secret
      </Button>

      <AlertDialog
        open={confirming}
        onOpenChange={(open) => !open && !client.isMutating({ mutationKey }) && setConfirming(false)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Rotate the client secret?</AlertDialogTitle>
            <AlertDialogDescription>
              The current secret stops working at once. Widget tokens that your
              backend signed with it are refused, and your backend cannot sign
              new ones until you give it the new secret. The client ID does not
              change.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="secondary" disabled={rotating} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={rotating || rotate.isPending}
              onClick={() => { if (!client.isMutating({ mutationKey })) rotate.mutate({}); }}
            >
              Rotate secret
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <SecretDialog
        secret={rotate.data?.clientSecret ?? null}
        title="New client secret"
        description="Copy the new secret to your backend now. The old secret no longer works."
        label="Client secret"
        onClose={rotate.reset}
      />
    </>
  );
}
