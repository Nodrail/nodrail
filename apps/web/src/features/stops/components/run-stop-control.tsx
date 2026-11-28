"use client";

import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { StatusBadge } from "@/components/app/status-badge";
import type { RunStopDto } from "@/contracts/v1/stops";
import { formatUtc } from "@/lib/time";
import { runStopConfirm } from "../run-stop-confirm";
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
        <ConfirmDialog
          key={stop ? "resume" : "stop"}
          triggerLabel={stop ? "Resume run" : "Stop run"}
          triggerVariant={stop ? "outline" : undefined}
          {...runStopConfirm({ workspace, environment, run })}
        />
      ) : null}
    </section>
  );
}
