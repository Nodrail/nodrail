import type { ConfirmProps } from "@/components/app/confirm-dialog";
import { FormField } from "@/components/app/form-field";
import type { RunStopDto } from "@/contracts/v1/stops";
import { resumeRunAction, stopRunAction } from "./actions";

/** The run a console stop or resume is about, and where it is. */
export type RunStopTarget = {
  workspace: string;
  environment: string;
  run: { id: string; key: string; stop: RunStopDto | null };
};

/**
 * The confirmation that stops a run, asking why, or resumes a stopped one:
 * the same on a run's page and in a list of runs.
 */
export function runStopConfirm({
  workspace,
  environment,
  run,
}: RunStopTarget): ConfirmProps<unknown> {
  const target = { workspace, environment, runId: run.id };
  if (run.stop)
    return {
      kicker: "Resume run",
      title: `Resume ${run.key}?`,
      confirmLabel: "Resume run",
      confirmVariant: "default",
      action: resumeRunAction.bind(null, target),
      children: (
        <p>
          The rules decide this run&apos;s calls again. Calls denied while it
          was stopped aren&apos;t retried for the agent.
        </p>
      ),
    };
  return {
    kicker: "Stop run",
    title: `Stop ${run.key}?`,
    confirmLabel: "Stop run",
    action: stopRunAction.bind(null, target),
    children: (
      <>
        <p>
          Every call in this run is denied until a person resumes it. The agent
          is told why and that it can be resumed.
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
      </>
    ),
  };
}
