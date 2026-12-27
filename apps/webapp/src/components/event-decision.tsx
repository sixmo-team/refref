import { useMemo, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { StatusBadge } from "@refref/ui/components/status-badge";
import { Button } from "@refref/ui/components/ui/button";
import { formatAgo, formatCount, formatTimestamp } from "@refref/ui/lib/format";
import {
  projectHref,
  useConsoleHistory,
  useConsoleQuery,
  useUrlWorkspaceId,
} from "../lib/console";
import { uniqueById } from "../lib/customer-rows";
import {
  attributionReasonLabels,
  evaluationReasonLabel,
  processingReasonLabels,
  touchKindLabels,
} from "../lib/event-status";

/**
 * Why an Event got its decision, from core's `diagnoseEvent` (the same
 * service as `/v1`): credited or not, the reason, the winning touch
 * and its referrer, the touches that the decision compared, and the reward
 * evaluations. It loads when it shows.
 */
export function EventDecision({
  projectId,
  eventId,
  nameOf,
}: {
  projectId: string;
  eventId: string;
  /** The display name of a participant, when the page has loaded it. */
  nameOf?: (participantId: string) => string;
}) {
  const workspaceId = useUrlWorkspaceId();
  const diagnosis = useConsoleHistory("events.diagnosis", { eventId }, projectId);
  const first = diagnosis.data?.pages[0];
  const decision = first?.attribution[0];
  const referral = useConsoleQuery(
    "referrals.getById",
    { id: decision?.referralId ?? "" },
    projectId,
    { enabled: Boolean(decision?.referralId) },
  );
  const programs = useConsoleQuery("program.getAll", {}, projectId);
  const names = useMemo(
    () => new Map(programs.data?.map((p) => [p.id, p.name] as const)),
    [programs.data],
  );
  const evaluations = useMemo(
    () => uniqueById(diagnosis.data?.pages.flatMap((page) => page.evaluations) ?? []),
    [diagnosis.data],
  );

  if (!first)
    return diagnosis.error ? (
      <p role="alert" className="text-danger text-[12px]">
        {diagnosis.error.message}
      </p>
    ) : (
      <p className="text-muted-foreground text-[12px]">Loading why…</p>
    );
  const { event } = first;
  const referrerId = referral.data?.referrerParticipantId;
  const earned = evaluations.filter((row) => row.outcome === "earned").length;
  const notEarned = evaluations.filter((row) => row.outcome === "no_reward");

  const rows: [string, ReactNode][] = [];
  if (decision?.touch)
    rows.push([
      "Winning touch",
      <span key="touch">
        {touchKindLabels[decision.touch.kind]}{" "}
        <span
          className="text-muted-foreground"
          title={formatTimestamp(decision.touch.occurredAt)}
        >
          {formatAgo(decision.touch.occurredAt)}
        </span>
      </span>,
    ]);
  if (decision?.referralId)
    rows.push([
      "Referrer",
      referrerId ? (
        <Link
          key="referrer"
          to={projectHref(workspaceId, projectId, `participants/${referrerId}`)}
          className="hover:underline"
        >
          {nameOf?.(referrerId) ?? referrerId}
        </Link>
      ) : (
        "Loading…"
      ),
    ]);
  if (decision?.programId)
    rows.push(["Program", names.get(decision.programId) ?? "Program"]);
  if (decision?.touchCounts && decision.outcome === "unattributed")
    rows.push([
      "Touches",
      `${formatCount(decision.touchCounts.candidate)} found · ${formatCount(decision.touchCounts.eligible)} eligible · ${formatCount(decision.touchCounts.selfExcluded)} their own`,
    ]);
  if (evaluations.length > 0)
    rows.push([
      "Rewards",
      <span key="rewards">
        {formatCount(evaluations.length)} loaded: {formatCount(earned)} earned
        {notEarned.length > 0 && (
          <span className="text-muted-foreground">
            {" "}
            · {formatCount(notEarned.length)} not earned:{" "}
            {[
              ...new Set(
                notEarned.map((row) => evaluationReasonLabel(row.reason)),
              ),
            ].join("; ")}
          </span>
        )}
      </span>,
    ]);

  return (
    <div className="space-y-2 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        {decision ? (
          decision.outcome === "attributed" ? (
            <StatusBadge tone="success" shape="done">
              Credited
            </StatusBadge>
          ) : (
            <StatusBadge tone="muted" shape="stopped">
              Not credited
            </StatusBadge>
          )
        ) : (
          <StatusBadge tone="info" shape="waiting">
            No decision yet
          </StatusBadge>
        )}
        <span>
          {decision
            ? attributionReasonLabels[decision.reason]
            : event.processingReason
              ? `${processingReasonLabels[event.processingReason]}. A waiting event is not a missed referral.`
              : "RefRef has not decided this event yet."}
        </span>
      </div>
      {rows.length > 0 && (
        <dl className="divide-y rounded-md border">
          {rows.map(([label, value]) => (
            <div
              key={label}
              className="grid grid-cols-[6.5rem_1fr] items-center gap-2 px-3 py-1.5"
            >
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {evaluations.length > 0 && (
        <details>
          <summary className="cursor-pointer">Rule decisions</summary>
          <ul className="max-h-64 divide-y overflow-auto">
            {evaluations.map((row) => (
              <li key={row.id} className="py-1 break-words">
                {names.get(row.programId) ?? row.programId}:{" "}
                {row.outcome === "earned"
                  ? "Earned"
                  : `Not earned: ${evaluationReasonLabel(row.reason)}`}
                <div className="text-muted-foreground font-mono">
                  {row.id} · Rule {row.ruleId} · Terms {row.termsVersionId}
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
      {diagnosis.error && (
        <p role="alert" className="text-danger">{diagnosis.error.message}</p>
      )}
      {diagnosis.hasNextPage && (
        <Button
          size="sm"
          variant="ghost"
          disabled={diagnosis.isFetching}
          onClick={() => void diagnosis.fetchNextPage({ cancelRefetch: false })}
        >
          Load more decisions
        </Button>
      )}
    </div>
  );
}
