import { createFileRoute } from "@tanstack/react-router";
import { useConsoleQuery } from "../../../../../../lib/console";
import { projectAnswers } from "../../../../../../lib/project-onboarding";
import { MobileAppCard } from "../../../../../../components/settings/mobile-app-card";
import { ProjectBrandCard } from "../../../../../../components/settings/project-brand-card";
import { QualifyingEventsCard } from "../../../../../../components/settings/qualifying-events-card";
import { UpdateProjectNameCard } from "../../../../../../components/settings/update-project-name-card";
import { UpdateProjectUrlCard } from "../../../../../../components/settings/update-project-url-card";

export const Route = createFileRoute(
  "/_app/$workspaceId/_shell/$projectId/settings/general",
)({
  component: function ProjectGeneralSettings() {
    const { projectId } = Route.useParams();
    const { data, isError } = useConsoleQuery("project.get", {}, projectId);
    if (isError && !data) return <p role="alert">Project details are no longer available.</p>;
    const answers = projectAnswers(data?.metadata ?? null);
    return (
      <div key={projectId} className="flex flex-col gap-4">
        <UpdateProjectNameCard projectId={projectId} />
        <UpdateProjectUrlCard projectId={projectId} />
        {answers && (
          <section className="rounded-xl border bg-card p-6 text-sm">
            <h2 className="text-base font-medium">Product details</h2>
            <p className="text-muted-foreground">Setup answers only. These do not connect a payment service.</p>
            <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-2">
              <dt>Product type</dt><dd>{answers.type}</dd>
              <dt>Goals</dt><dd>{answers.use}</dd>
              <dt>Payment provider</dt><dd className="break-all">{answers.provider}</dd>
            </dl>
          </section>
        )}
        <ProjectBrandCard projectId={projectId} />
        <MobileAppCard projectId={projectId} />
        <QualifyingEventsCard projectId={projectId} />
      </div>
    );
  },
});
