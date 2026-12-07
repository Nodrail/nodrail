// The run's own events, which belong to no agent or step, and a job's
// lifecycle among them (`nodrail job run`): each attempt's start, how it
// ended, and a run limit's refusal while it ran. Pure.
import { z } from "zod";
import { DENIAL_ID } from "./host-denial.ts";
import { JOB_NAME, JOB_OUTCOMES, JOB_TRIGGERS } from "./job-brief.ts";
import type { RunEvent } from "./runs.ts";

const at = z.iso.datetime({ offset: true });
const job = z.string().regex(JOB_NAME);
const attempt = z.number().int().min(1).max(10);
/**
 * One `nodrail job run`: runs of one job on one key value share a run, so
 * each invocation's attempts are told apart by it.
 */
const invocation = z.string().regex(/^[0-9a-f]{8}$/);

/** A declared job started an attempt: which job, what started it, which attempt. */
export const runStartedEvent = z
  .object({
    type: z.literal("run.started"),
    at,
    job,
    trigger: z.enum(JOB_TRIGGERS),
    invocation,
    attempt,
  })
  .strict();

/**
 * How a job's attempt ended: `refused` when a run limit on its key was
 * full, before the host started or while it ran; `stopped` when the run
 * was stopped or the runner interrupted; `not_started` when it couldn't
 * start (a missing secret, a host that isn't there or doesn't enforce the
 * policy). The host's exit code, when it had one.
 */
export const runFinishedEvent = z
  .object({
    type: z.literal("run.finished"),
    at,
    job,
    invocation,
    attempt,
    outcome: z.enum(JOB_OUTCOMES),
    exit_code: z.number().int().nullable(),
  })
  .strict();

/**
 * A job's call the hook refused for a full run limit, by the limit's id:
 * the attempt it ran in ends `refused`, whatever the host's exit code.
 * Recorded only in a job's session.
 */
export const runLimitedEvent = z
  .object({
    type: z.literal("run.limited"),
    at,
    limit: z.string().regex(DENIAL_ID),
  })
  .strict();

/** A job's lifecycle events, as the run's union takes them. */
export const lifecycleEvents = [
  runStartedEvent,
  runFinishedEvent,
  runLimitedEvent,
] as const;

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
      | "run.finished"
      | "run.limited";
  }
>;
const RUN_STATE_TYPES = new Set<RunEvent["type"]>([
  "run.stopped",
  "run.resumed",
  "run.key",
  "run.started",
  "run.finished",
  "run.limited",
]);
/** Everything an agent did in the run: every event but the run's own. */
export type AgentEvent = Exclude<RunEvent, RunStateEvent>;
export const isAgentEvent = (event: RunEvent): event is AgentEvent =>
  !RUN_STATE_TYPES.has(event.type);

/** A job's attempt: running, or how it ended. */
export type JobState = {
  job: string;
  attempt: number;
  outcome: (typeof JOB_OUTCOMES)[number] | "running";
};

type Lifecycle = Extract<RunEvent, { type: "run.started" | "run.finished" }>;
const isLifecycle = (event: RunEvent | undefined): event is Lifecycle =>
  event?.type === "run.started" || event?.type === "run.finished";

/** How the attempt a start began stands, from the events after it. */
function attemptState(
  events: readonly RunEvent[],
  start: Extract<RunEvent, { type: "run.started" }>,
  from: number,
): JobState {
  const finish = events
    .slice(from)
    .find(
      (event) =>
        event.type === "run.finished" &&
        event.invocation === start.invocation &&
        event.attempt === start.attempt,
    ) as Extract<RunEvent, { type: "run.finished" }> | undefined;
  return {
    job: start.job,
    attempt: start.attempt,
    outcome: finish?.outcome ?? "running",
  };
}

/**
 * The job the run belongs to and where it stands, or null when no job ran
 * in it: an attempt still running, if one is, else the latest end. Another
 * invocation's refusal never hides one that runs.
 */
export function jobState(events: readonly RunEvent[]): JobState | null {
  let latest: JobState | null = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isLifecycle(event)) continue;
    const state =
      event.type === "run.started"
        ? attemptState(events, event, index + 1)
        : { job: event.job, attempt: event.attempt, outcome: event.outcome };
    if (state.outcome === "running") return state;
    latest ??= state;
  }
  return latest;
}

/**
 * The attempt an event at `index` happened in, and how it stands: the
 * latest start before it, of an invocation that hadn't finished it yet;
 * null when it happened in no job's attempt.
 */
export function jobStateAt(
  events: readonly RunEvent[],
  index: number,
): JobState | null {
  for (let at = index - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event?.type !== "run.started") continue;
    const state = attemptState(events, event, at + 1);
    const ended = events
      .slice(at + 1, index)
      .some(
        (each) =>
          each.type === "run.finished" &&
          each.invocation === event.invocation &&
          each.attempt === event.attempt,
      );
    if (!ended) return state;
  }
  return null;
}
