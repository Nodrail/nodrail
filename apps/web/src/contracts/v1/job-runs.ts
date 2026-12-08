import { z } from "zod";

/**
 * Job runs (J3): each attempt of a declared job (`jobs:` in nodrail.yaml,
 * `nodrail job run`), as its runner said it started and ended (what it
 * sends: job-lifecycle.ts), and how runs show them. The job's name, what
 * started it, where it ran, which attempt, times, outcome and exit code:
 * never the brief, the event, the environment or a secret.
 */

/** What started an attempt: a person or CI step, a GitHub event, a schedule. */
export const jobTriggers = ["manual", "github", "schedule"] as const;
/** Where it ran: the machine that ran `nodrail job run`, a workflow, a launcher. */
export const jobRunners = ["local", "github-actions", "command"] as const;
/** How an attempt ended, as its runner said. */
export const endedOutcomes = [
  "succeeded",
  "failed",
  "timed_out",
  "stopped",
  "refused",
  "not_started",
] as const;
/**
 * How an attempt stands when read: as it ended, or `unknown` when it was
 * left running past its deadline (its runner was killed, so nothing ended
 * it). One still running has none.
 */
export const jobOutcomes = [...endedOutcomes, "unknown"] as const;

/**
 * Whom an attempt's outcome is from: the host's `nodrail job run`
 * (`runner`); or, from a job's workflow, GitHub's result for the job that
 * ran the agent (`github`), or the outcome that job reported, kept only
 * when it agrees with GitHub's result (`hint`).
 */
export const outcomeBases = ["runner", "github", "hint"] as const;
export type OutcomeBasis = (typeof outcomeBases)[number];

/** GitHub's result for a workflow's job (`needs.<job>.result`). */
export const githubResults = [
  "success",
  "failure",
  "cancelled",
  "skipped",
] as const;
export type GithubResult = (typeof githubResults)[number];

export type JobTrigger = (typeof jobTriggers)[number];
export type JobRunner = (typeof jobRunners)[number];
export type JobOutcome = (typeof jobOutcomes)[number];

/** A job's name, as `jobs:` declares it. */
export const jobName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

// ── Reads ──────────────────────────────────────────────────────────────────

/**
 * One input an attempt read, as kept and read (snake_case): its query,
 * where it read, how many steps, and the steps shown with their run here.
 */
export const attemptInputRead = z.object({
  name: z.string(),
  query: z.string(),
  digest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullable()
    .describe(
      "The saved query's digest as the attempt read it: another digest is another query",
    ),
  source: z.enum(["local", "cloud"]),
  count: z.number().int(),
  steps: z.array(z.object({ step: z.string(), run_id: z.uuid().nullable() })),
});

/** One input an attempt read: its query, how many steps, and those shown. */
export type AttemptInputDto = {
  name: string;
  query: string;
  /** The saved query's digest as read (`sha256:…`); null if not reported. */
  digest: string | null;
  source: "local" | "cloud";
  count: number;
  /** The steps shown, each with this environment's run it was in, if known. */
  steps: { step: string; runId: string | null }[];
};

/** One attempt of a job in a run, newest first in its run. */
export type RunAttemptDto = {
  invocation: string;
  attempt: number;
  trigger: JobTrigger;
  runner: JobRunner;
  startedAt: string | null;
  finishedAt: string | null;
  /** Null while it runs. */
  outcome: JobOutcome | null;
  exitCode: number | null;
  /** Whom the outcome is from; null while it runs. */
  outcomeBasis: OutcomeBasis | null;
  /**
   * What the attempt's inputs read, as its start reported (J5): each
   * input's saved query, where it read and how many steps it returned, and
   * the steps its brief showed, each with the run it maps to here, when
   * one does. Empty when it read none or its host didn't say.
   */
  inputs: AttemptInputDto[];
  /** The GitHub Actions run, from its workflow's token; null elsewhere. */
  github: {
    repository: string;
    runId: string;
    runAttempt: number;
    url: string;
  } | null;
};

/**
 * The job a run is: its name, what started its newest attempt, how that
 * one stands (null while it runs), and its attempts, newest first, up to
 * {@link RUN_ATTEMPTS_SHOWN}.
 */
export type RunJobDto = {
  name: string;
  trigger: JobTrigger;
  outcome: JobOutcome | null;
  attempts: RunAttemptDto[];
};

export const RUN_ATTEMPTS_SHOWN = 20;

/** A GitHub Actions run attempt's page. */
export const githubRunUrl = (
  repository: string,
  runId: string,
  attempt: number,
) =>
  `https://github.com/${repository}/actions/runs/${runId}/attempts/${attempt}`;

/** Attempts of one job in a window, by how they stand. */
export type JobOutcomeCountsDto = {
  job: string;
  attempts: number;
  /** Started, not ended, before its deadline. */
  running: number;
  outcomes: Record<JobOutcome, number>;
};

export type JobInsightsDto = { days: number; jobs: JobOutcomeCountsDto[] };
