import { useEffect, useState } from "react";
import { useForm } from "@tanstack/react-form";
import { toast } from "@refref/ui/components/toast";
import { projectWebsite } from "../../lib/project-onboarding";
import { ProjectLinkDestinations } from "./project-link-destinations";
import { Button } from "@refref/ui/components/ui/button";
import { Card, CardContent, CardFooter } from "@refref/ui/components/ui/card";
import { Input } from "@refref/ui/components/ui/input";
import { Separator } from "@refref/ui/components/ui/separator";
import { Skeleton } from "@refref/ui/components/ui/skeleton";
import { useConsoleMutation, useConsoleQuery } from "../../lib/console";

export function UpdateProjectUrlCard({ projectId }: { projectId: string }) {
  const [confirming, setConfirming] = useState(false);
  const { data: project, isLoading } = useConsoleQuery(
    "project.get",
    {},
    projectId,
  );

  const updateProjectMutation = useConsoleMutation("project.update", {
    projectId,
    invalidates: ["project.get", "project.getAll"],
    onSuccess: () => {
      toast.success("Project URL updated successfully");
    },
    onError: (error) => {
      toast.error(error.message || "Failed to update project URL");
    },
  });

  const form = useForm({
    defaultValues: {
      url: project?.url || "",
    },
    onSubmit: ({ value }) => {
      if (!project || confirming || updateProjectMutation.isPending) return;

      const website = projectWebsite(value.url);
      if (!website) return;
      if (website === project.url) {
        toast.error("Project URL is the same");
        return;
      }

      updateProjectMutation.mutate({ url: website });
    },
  });

  // Update form values when project data loads
  useEffect(() => {
    if (project) {
      form.setFieldValue("url", project.url ?? "");
    }
  }, [project, form]);

  if (isLoading || !project) {
    return (
      <Card className="w-full pb-0 text-start">
        <div className="flex justify-between items-center px-6 pt-6">
          <div className="space-y-2">
            <div className="text-base font-medium">Project URL</div>
            <div className="text-sm text-muted-foreground">
              The website URL for your project
            </div>
          </div>
        </div>
        <CardContent>
          <Skeleton className="h-9 w-full" />
        </CardContent>
        <CardFooter className="flex flex-col justify-between gap-4 rounded-b-xl md:flex-row border-t bg-sidebar !py-5">
          <div className="text-center text-muted-foreground text-xs md:text-start md:text-sm">
            Enter a valid URL for your product website.
          </div>
        </CardFooter>
      </Card>
    );
  }

  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <Card className="w-full pb-0 text-start">
          <div className="flex justify-between items-center px-6 pt-6">
            <div className="space-y-2">
              <div className="text-base font-medium">Project URL</div>
              <div className="text-sm text-muted-foreground">
                The website URL for your project
              </div>
            </div>
          </div>
          <CardContent>
            <form.Field
              name="url"
              validators={{
                onChange: ({ value }) => {
                  if (!value.trim() && !project.url) return undefined;
                  return projectWebsite(value) ? undefined : "Enter a valid website or choose Remove website.";
                },
              }}
            >
              {(field) => (
                <div className="space-y-1">
                  <Input
                    inputMode="url"
                    aria-label="Project URL"
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    disabled={updateProjectMutation.isPending}
                    placeholder="https://example.com"
                  />
                  {field.state.meta.errors.length > 0 && (
                    <p className="text-xs text-destructive">
                      {field.state.meta.errors.join(", ")}
                    </p>
                  )}
                </div>
              )}
            </form.Field>
          </CardContent>
          <Separator />
          <CardFooter className="flex flex-col justify-between gap-4 rounded-b-xl md:flex-row border-t bg-sidebar !py-5">
            {confirming ? <>
              <span className="text-sm" role="alert">Remove the website for this environment only?</span>
              <div className="flex gap-2">
                <Button type="button" variant="outline" onClick={() => setConfirming(false)}>Keep website</Button>
                <Button type="button" variant="destructive" onClick={() => {
                  setConfirming(false);
                  updateProjectMutation.mutate({ url: null });
                }}>Confirm removal</Button>
              </div>
            </> : <>
              {project.url ? (
                <Button type="button" variant="outline" disabled={updateProjectMutation.isPending}
                  onClick={() => setConfirming(true)}>Remove website</Button>
              ) : <span className="text-muted-foreground text-sm">This Project has no website.</span>}
              <Button type="submit" disabled={updateProjectMutation.isPending}>
                {updateProjectMutation.isPending ? "Saving..." : "Save"}
              </Button>
            </>}
          </CardFooter>
        </Card>
      </form>
      {updateProjectMutation.error?.status === 409 && (
        <ProjectLinkDestinations projectId={projectId} issues={updateProjectMutation.error.details} />
      )}
    </>
  );
}
