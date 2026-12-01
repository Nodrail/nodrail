// What the run hook records beside a decision: steps starting, and telling
// reporting about each event once the ledger has it.
import { record } from "./ledger.ts";
import type { LocalHookOptions, StepReport } from "./local-hook.ts";
import type { Step } from "./run-steps.ts";
import type { RunEvent } from "./runs.ts";

type Placed = { directory: string; run: string };

/** Reporting is told after the ledger has the event; it never blocks. */
export function reported(
  options: Pick<LocalHookOptions, "report">,
  run: string,
  entry: RunEvent,
  step?: StepReport,
) {
  try {
    if (step) options.report?.(run, entry, step);
    else options.report?.(run, entry);
  } catch {
    // Telemetry never changes a decision.
  }
}

/** A step starting, if any, recorded and reported. */
export function startStep(
  step: Step | null,
  options: LocalHookOptions,
  at: Placed,
) {
  if (!step) return;
  const entry = {
    type: "step.started",
    step: step.id,
    agent: step.agent,
    at: options.now.toISOString(),
  } as const;
  record(at.directory, at.run, entry);
  reported(options, at.run, entry);
}
