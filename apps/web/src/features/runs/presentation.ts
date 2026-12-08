import type { Tone } from "@/components/app/tones";
import { outcomeLabels } from "@/contracts/v1/glossary";
import type {
  JobOutcome,
  JobRunner,
  JobTrigger,
  OutcomeBasis,
} from "@/contracts/v1/job-runs";
import {
  evaluationLabels,
  type RunActionDto,
  type RunStepDto,
} from "@/contracts/v1/runs";

export const evaluationTones: Record<RunActionDto["evaluation"], Tone> = {
  ready: "success",
  denied: "danger",
};

/**
 * How an action in a run was decided: "Held" for a gate or budget that
 * denied it, otherwise what the rules said.
 */
export function actionOutcome(action: RunActionDto): {
  tone: Tone;
  label: string;
} {
  if (action.pauseDenial) return { tone: "danger", label: action.pauseDenial };
  if (action.hold) return { tone: "warning", label: outcomeLabels.held };
  return {
    tone: evaluationTones[action.evaluation],
    label: evaluationLabels[action.evaluation],
  };
}

/** A verdict is what the agent reported; a step with none never meets a gate. */
export function reportTone(finished: boolean, verdict: string | null): Tone {
  if (!finished) return "neutral";
  if (verdict === null) return "warning";
  return /^(pass|ship|done|ok|approved)/.test(verdict) ? "success" : "danger";
}

export const verdictTone = (step: RunStepDto): Tone =>
  reportTone(step.finishedAt !== null, step.verdict);

export const verdictText = (step: RunStepDto) =>
  step.finishedAt ? (step.verdict ?? "No verdict") : "Running";

export const runPath = (base: string, id: string) =>
  `${base}/activity/runs/${id}`;

/** How a job's attempt ended, in words and tone; one running has none. */
export const jobOutcomeLabels: Record<
  JobOutcome,
  { tone: Tone; label: string }
> = {
  succeeded: { tone: "success", label: "Succeeded" },
  failed: { tone: "danger", label: "Failed" },
  timed_out: { tone: "danger", label: "Timed out" },
  stopped: { tone: "neutral", label: "Stopped" },
  refused: { tone: "warning", label: "Refused by a run limit" },
  not_started: { tone: "warning", label: "Not started" },
  unknown: { tone: "neutral", label: "Unknown: its runner stopped" },
};

/** An attempt's outcome, or that it still runs. */
export const attemptOutcome = (outcome: JobOutcome | null) =>
  outcome
    ? jobOutcomeLabels[outcome]
    : { tone: "neutral" as const, label: "Running" };

/** Whom an attempt's outcome is from, in words. */
export const outcomeBasisLabels: Record<OutcomeBasis, string> = {
  runner: "as nodrail job run reported it",
  github: "as GitHub ended the job that ran the agent",
  hint: "as that job reported it, which agrees with GitHub's result",
};

/** What started a job's attempt, in words. */
export const jobTriggerLabels: Record<JobTrigger, string> = {
  manual: "Started by hand",
  github: "A GitHub event",
  schedule: "A schedule",
};

/** Where a job's attempt ran, in words. */
export const jobRunnerLabels: Record<JobRunner, string> = {
  local: "Local",
  "github-actions": "GitHub Actions",
  command: "Your launcher",
};
