import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import { useSignOut } from "../../lib/sign-out";
import { useMutation } from "@tanstack/react-query";
import { config } from "../../lib/config";

/**
 * A portal account opts into a personal Workspace here, never by viewing the page.
 */
export const Route = createFileRoute("/_app/no-workspace")({
  beforeLoad: ({ context: { workspaceId } }) => {
    if (workspaceId !== null) redirect({ to: "/", replace: true, throw: true });
  },
  component: function NoWorkspace() {
    const signOut = useSignOut();
    const create = useMutation({
      mutationFn: async () => {
        const response = await fetch(`${config.coreURL}/api/auth/refref/personal-workspace`, {
          method: "POST", credentials: "include", redirect: "error",
        });
        if (response.status !== 204) throw new Error("Workspace activation failed");
      },
      onSuccess: () => window.location.replace("/"),
    });
    return (
      <div className="bg-background grid min-h-svh place-items-center p-6">
        <div className="max-w-sm space-y-4 text-center">
          <h1 className="font-heading text-[22px] font-semibold">
            No Workspace
          </h1>
          <p className="text-muted-foreground text-[13px]">
            You can keep using the participant portal without creating a Workspace.
          </p>
          {create.isError && <p role="alert">Could not create a Workspace. Verify your email and try again.</p>}
          <div className="flex flex-wrap justify-center gap-2">
            <Button disabled={create.isPending} onClick={() => create.mutate()}>Create personal Workspace</Button>
            {/* A full page load starts with an empty query cache. */}
            <Button onClick={() => window.location.assign("/")}>
              Load again
            </Button>
            <Button nativeButton={false} variant="outline" render={<Link to="/settings/account/profile" />}>Profile</Button>
            <Button nativeButton={false} variant="outline" render={<Link to="/participant-portal" />}>Partner portal</Button>
            <Button variant="outline" onClick={signOut}>
              Sign out
            </Button>
          </div>
        </div>
      </div>
    );
  },
});
