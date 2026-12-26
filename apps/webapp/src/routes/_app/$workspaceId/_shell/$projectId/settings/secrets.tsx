import { createFileRoute } from "@tanstack/react-router";
import { SecretsPanel } from "../../../../../../components/developers/secrets-panel";
import { useRecordTitle } from "../../../../../../lib/record-title";

export const Route = createFileRoute(
  "/_app/$workspaceId/_shell/$projectId/settings/secrets",
)({
  component: function ProjectSecretsSettings() {
    const { projectId } = Route.useParams();
    useRecordTitle("Secrets");
    return <SecretsPanel projectId={projectId} />;
  },
});
