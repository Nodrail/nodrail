// The run's own events, which belong to no agent or step, and a job's
// lifecycle among them (`nodrail job run`): each attempt's start, and how
// it ended. Pure.
import { z } from "zod";
import { JOB_NAME, JOB_OUTCOMES, JOB_TRIGGERS } from "./job-brief.ts";
import type { RunEvent } from "./runs.ts";

const at = z.iso.datetime({ offset: true });
const job = z.string().regex(JOB_NAME);
const attempt = z.number().int().min(1).max(10);

/** A declared job started an attempt: which job, what started it, which attempt. */
export const runStartedEvent = z
  .object({
    type: z.literal("run.started"),
    at,
    job,
    trigger: z.enum(JOB_TRIGGERS),
    attempt,
  })
  .strict();

/**
 * How a job's attempt ended: `refused` when a run limit on its key was
 * full, so the host never started; `stopped` when the run was stopped or
 * the runner interrupted. The host's exit code, when it had one.
 */
export const runFinishedEvent = z
  .object({
    type: z.literal("run.finished"),
    at,
    job,
    attempt,
    outcome: z.enum(JOB_OUTCOMES),
    exit_code: z.number().int().nullable(),
  })
  .strict();

/**
 * The run's own events, stopped and resumed, its keys, and a job's starts
 * and finishes, which belong to no agent or step.
 */
export type RunStateEvent = Extract<
  RunEvent,
  {
    type:
      | "run.stopped"
      | "run.resumed"
      | "run.key"
      | "run.started"
      | "run.finished";
  }
>;
const RUN_STATE_TYPES = new Set<RunEvent["type"]>([
  "run.stopped",
  "run.resumed",
  "run.key",
  "run.started",
  "run.finished",
]);
/** Everything an agent did in the run: every event but the run's own. */
export type AgentEvent = Exclude<RunEvent, RunStateEvent>;
export const isAgentEvent = (event: RunEvent): event is AgentEvent =>
  !RUN_STATE_TYPES.has(event.type);

/** A job's run as its latest start or finish says: running, or how it ended. */
export type JobState = {
  job: string;
  attempt: number;
  outcome: (typeof JOB_OUTCOMES)[number] | "running";
};

/** The job the run belongs to and where it stands, or null when no job ran in it. */
export function jobState(events: readonly RunEvent[]): JobState | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "run.finished")
      return { job: event.job, attempt: event.attempt, outcome: event.outcome };
    if (event?.type === "run.started")
      return { job: event.job, attempt: event.attempt, outcome: "running" };
  }
  return null;
}
