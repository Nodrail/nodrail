// What the run hook records beside a decision: steps starting, and telling
// reporting about each event once the ledger has it.
import { readRun, record } from "./ledger.ts";
import { reportedIssue, type IssueReport } from "./hook-issue.ts";
import type { LocalHookOptions, StepReport } from "./local-hook.ts";
import type { Step } from "./run-steps.ts";
import type { RunEvent } from "./runs.ts";

type Placed = { directory: string; run: string };

/**
 * Reporting is told after the ledger has the event, with the run's issue;
 * it never blocks. The issue itself rides on every event, so its own
 * events, and a key ignored in favour of the pinned one, stay here.
 */
export function reported(
  options: Pick<LocalHookOptions, "report">,
  run: string,
  entry: RunEvent,
  { step, issue }: { step?: StepReport; issue: IssueReport | null },
) {
  if (entry.type === "run.issue") return;
  try {
    options.report?.(run, entry, step, issue);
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
  reported(options, at.run, entry, {
    issue: reportedIssue(readRun(at.directory, at.run), options),
  });
}
