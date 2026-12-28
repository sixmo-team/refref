import { useState, type FormEvent } from "react";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@refref/ui/components/ui/dialog";
import { FieldError } from "@refref/ui/components/ui/field";
import { Input } from "@refref/ui/components/ui/input";
import { Spinner } from "@refref/ui/components/ui/spinner";
import type { ConsoleRequest } from "@refref/api-contracts/apps/v1";
import { appTypes, goals, providers, projectWebsite } from "../lib/project-onboarding";
import {
  projectHref,
  useConsoleMutation,
  useUrlWorkspaceId,
} from "../lib/console";
import { Field } from "./form-field";

type Answers = NonNullable<ConsoleRequest<"project.create">["onboarding"]>;
const optionClass = "flex items-center gap-3 rounded-lg border px-3 py-2 text-sm has-checked:border-primary";

/**
 * Creates a Project: the Live Project and its Sandbox. The name is required;
 * the website is optional. After the creation, the Programs page of the new
 * Project opens, where the operator creates the first Program.
 */
export function CreateProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return open ? <ProjectForm close={() => onOpenChange(false)} /> : null;
}

function ProjectForm({ close }: { close: () => void }) {
  const workspaceId = useUrlWorkspaceId();
  const userId = useRouteContext({ from: "/_app", select: context => context.userId });
  const client = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [urlError, setUrlError] = useState<string>();
  const [step, setStep] = useState(0);
  const [useCase, setGoals] = useState<Answers["useCase"]>([]);
  const [appType, setType] = useState<Answers["appType"]>();
  const [paymentProvider, setProvider] = useState<Answers["paymentProvider"]>();
  const [other, setOther] = useState("");
  const mutationKey = ["project.create", workspaceId, userId];
  const create = useConsoleMutation("project.create", {
    mutationKey, expectedUserId: userId, invalidates: ["project.getAll"],
  });
  const pending = useIsMutating({ mutationKey }) > 0;
  const submitting = () => client.isMutating({ mutationKey }) > 0;
  // Always refresh the list, but navigate only while this form still owns the request.
  const save = (input: ConsoleRequest<"project.create">) => create.mutate(input, {
    onSuccess: project => {
      close();
      void navigate({ to: projectHref(workspaceId, project.id, "programs") });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || submitting()) return;
    const website = projectWebsite(url);
    if (website === null) {
      setUrlError("Enter a hostname or an HTTP or HTTPS address without credentials.");
      return;
    }
    setUrlError(undefined);
    if (step === 0 && (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "details") {
      setStep(1);
      return;
    }
    const project = { name: name.trim(), ...(website && { url: website }) };
    if (step === 0) return save(project);
    if (!useCase.length) return;
    if (step === 1) return setStep(2);
    if (!appType) return;
    if (step === 2) return setStep(3);
    if (!paymentProvider || (paymentProvider === "other" && !other.trim())) return;
    save({ ...project, onboarding: {
      appType, useCase, paymentProvider,
      ...(paymentProvider === "other" && { otherPaymentProvider: other.trim() }),
    } });
  }

  return (
    <Dialog open onOpenChange={next => { if (!next && !submitting()) close(); }}>
      <DialogContent className="sm:max-w-md">
    <form className="grid gap-4" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{step ? `About ${name.trim()}` : "Create a Project"}</DialogTitle>
        <DialogDescription aria-live="polite">
          {step === 0 ? "Create a Live Project and a Sandbox. Product details are optional."
            : `Product details · ${step} of 3. Answers won't change billing or activate any services.`}
        </DialogDescription>
      </DialogHeader>
      {step === 0 && <>
        <Field id="project-name" label="Name">
          <Input id="project-name" required maxLength={100} placeholder="Acme" value={name}
            onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field id="project-url" label="Website" optional error={urlError}>
          <Input id="project-url" inputMode="url" placeholder="https://example.com" value={url}
            aria-invalid={urlError !== undefined} aria-describedby={urlError ? "project-url-help" : undefined}
            onChange={(event) => setUrl(event.target.value)} />
        </Field>
      </>}
      {step === 1 && <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">Goals (choose one or both)</legend>
        {(Object.keys(goals) as (keyof typeof goals)[]).map(goal => (
          <label key={goal} className={optionClass}>
            <input id={`goal-${goal}`} type="checkbox" checked={useCase.includes(goal)}
              onChange={(event) => setGoals(event.target.checked ? [...useCase, goal] : useCase.filter(g => g !== goal))} />
            {goals[goal]}
          </label>
        ))}
      </fieldset>}
      {step === 2 && <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">Product type</legend>
        {(Object.keys(appTypes) as (keyof typeof appTypes)[]).map(type => (
          <label key={type} className={optionClass}>
            <input id={`app-${type}`} type="radio" name="app-type" checked={appType === type} onChange={() => setType(type)} />
            {appTypes[type]}
          </label>
        ))}
      </fieldset>}
      {step === 3 && <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">Payment provider</legend>
        {(Object.keys(providers) as (keyof typeof providers)[]).map(key => (
          <label key={key} className={optionClass}>
            <input id={`provider-${key}`} type="radio" name="provider" checked={paymentProvider === key}
              onChange={() => setProvider(key)} />
            {providers[key]}
          </label>
        ))}
        {paymentProvider === "other" && <Field id="project-provider" label="Provider name">
          <Input id="project-provider" required value={other} onChange={event => setOther(event.target.value)} />
        </Field>}
      </fieldset>}
      <FieldError>{create.error?.message}</FieldError>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={() => step === 0 ? close() : setStep(step - 1)}>
          {step === 0 ? "Cancel" : "Back"}
        </Button>
        <Button type="submit" disabled={pending || !name.trim() || (step === 1 && !useCase.length) ||
          (step === 2 && !appType) || (step === 3 && (!paymentProvider || (paymentProvider === "other" && !other.trim())))}>
          {pending && <Spinner />}
          {step === 1 || step === 2 ? "Next" : "Create Project"}
        </Button>
        {step === 0 && <Button type="submit" value="details" variant="outline" disabled={pending || !name.trim()}>
          Add details
        </Button>}
      </DialogFooter>
    </form>
      </DialogContent>
    </Dialog>
  );
}
