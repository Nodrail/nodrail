"use client";

import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { FormField } from "@/components/app/form-field";
import { StatusBadge } from "@/components/app/status-badge";
import type { RunStopDto } from "@/contracts/v1/stops";
import { formatUtc } from "@/lib/time";
import { resumeRunAction, stopRunAction } from "../actions";
import { stoppedBy } from "../stop-words";

type Props = {
  workspace: string;
  environment: string;
  run: { id: string; key: string; stop: RunStopDto | null };
  /** Whether this person may stop and resume runs (agent management). */
  canManage: boolean;
};

/**
 * A run's kill switch. Stopping denies every call in the run, whatever the
 * rules say, until a person resumes it; the agent is told the reason. A
 * stop asks for a reason and never waits for anything.
 */
export function RunStopControl({
  workspace,
  environment,
  run,
  canManage,
}: Props) {
  const { stop } = run;
  const target = { workspace, environment, runId: run.id };
  return (
    <section
      aria-label="Stop or resume this run"
      data-slot="run-stop"
      className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-card p-4"
    >
      <div className="grid gap-1 text-sm">
        {stop ? (
          <>
            <p>
              <StatusBadge tone="danger">Stopped</StatusBadge> by{" "}
              {stoppedBy(stop)} · {formatUtc(stop.at)}
            </p>
            <p data-slot="run-stop-reason">{stop.reason}</p>
            <p className="text-muted-foreground">
              Every call in this run is denied until it is resumed.
            </p>
          </>
        ) : (
          <p className="text-muted-foreground">
            Stopping this run denies every call in it, whatever the rules say,
            until a person resumes it.
          </p>
        )}
      </div>
      {canManage ? (
        stop ? (
          <ConfirmDialog
            key="resume"
            triggerLabel="Resume run"
            triggerVariant="outline"
            kicker="Resume run"
            title={`Resume ${run.key}?`}
            confirmLabel="Resume run"
            confirmVariant="default"
            action={resumeRunAction.bind(null, target)}
          >
            <p>
              The rules decide this run&apos;s calls again. Calls denied while
              it was stopped aren&apos;t retried for the agent.
            </p>
          </ConfirmDialog>
        ) : (
          <ConfirmDialog
            key="stop"
            triggerLabel="Stop run"
            kicker="Stop run"
            title={`Stop ${run.key}?`}
            confirmLabel="Stop run"
            action={stopRunAction.bind(null, target)}
          >
            <p>
              Every call in this run is denied until a person resumes it. The
              agent is told why and that it can be resumed.
            </p>
            <FormField
              id={`stop-reason-${run.id}`}
              name="reason"
              label="Reason"
              hint="The agent sees this in every denial."
              maxLength={500}
              autoComplete="off"
              required
            />
          </ConfirmDialog>
        )
      ) : null}
    </section>
  );
}
