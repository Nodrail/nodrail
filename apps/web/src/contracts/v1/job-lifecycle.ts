import { z } from "zod";
import { runContext } from "@nodrail/sdk";
import {
  endedOutcomes,
  githubResults,
  jobName,
  jobRunners,
  jobTriggers,
} from "./job-runs";
import { runKeys } from "./runtime";

/**
 * What a job's runner sends of each attempt (J3): from a connected host
 * with its credential (`POST /runtime/runs/lifecycle`), or from a job's
 * GitHub Actions workflow with its OIDC token (`POST /runs/lifecycle`).
 */

/** How far an event's own time may be from the server's: queues wait. */
export const LIFECYCLE_PAST_DAYS = 7;
export const LIFECYCLE_SKEW_SECONDS = 300;

const instant = z.iso.datetime({ offset: true });

const common = {
  job: jobName,
  trigger: z.enum(jobTriggers),
  runner: z.enum(jobRunners),
  /** One `nodrail job run`: runs of one job on one key share a run. */
  invocation: z.string().regex(/^[0-9a-f]{8}$/),
  attempt: z.number().int().min(1).max(10),
  at: instant,
};

/** Steps of one input a start names, at most. */
export const MAX_INPUT_STEPS = 20;
/** A step id a start names, at most; the SDK leaves a longer one out. */
export const MAX_INPUT_STEP_ID = 100;
/** Inputs a start names, at most: what a job declares. */
export const MAX_ATTEMPT_INPUTS = 8;

/**
 * What one of the attempt's inputs read (`run.inputs`): the saved query,
 * its digest, where it read, how many steps it returned, and the steps
 * shown in the brief, each by its run's ref (the hash reports name runs
 * by) and its step id. Ids only: never a value, and never a run's name.
 */
export const attemptInput = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
    query: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    source: z.enum(["local", "cloud"]),
    count: z.number().int().min(0).max(1_000_000),
    steps: z
      .array(
        z
          .object({
            run: z.string().regex(/^[0-9a-f]{32}$/),
            step: z.string().min(1).max(MAX_INPUT_STEP_ID),
          })
          .strict(),
      )
      .max(MAX_INPUT_STEPS),
  })
  .strict();
export type AttemptInput = z.infer<typeof attemptInput>;

/**
 * An attempt starting, with when its runner ends it at the latest, and,
 * from a host whose job declares inputs, what they read.
 */
const started = z
  .object({
    ...common,
    event: z.literal("started"),
    deadline: instant,
    // At most about 30 KB as stored, under the column's 32 KiB check.
    inputs: z.array(attemptInput).max(MAX_ATTEMPT_INPUTS).optional(),
  })
  .strict();

/** An attempt ending, with how, and the host's (or launcher's) exit code. */
const finished = z
  .object({
    ...common,
    event: z.literal("finished"),
    outcome: z.enum(endedOutcomes),
    exit_code: z.number().int().min(-1024).max(1024).nullable(),
  })
  .strict();

export const lifecycleEvent = z.discriminatedUnion("event", [
  started,
  finished,
]);
export type LifecycleEvent = z.infer<typeof lifecycleEvent>;

/** The run a job names: `job:<name>:<values>`, its own job's. */
const jobRunKey = runContext.shape.run;

const sameJob = (body: { run: { key: string }; lifecycle: { job: string } }) =>
  body.run.key.startsWith(`job:${body.lifecycle.job}:`);

/**
 * What a connected host sends (`run.lifecycle`): the run, its keys declared
 * `share: cloud`, and the event.
 */
export const runtimeLifecycleInput = z
  .object({
    run: z.object({ key: jobRunKey, keys: runKeys.optional() }).strict(),
    lifecycle: lifecycleEvent,
  })
  .strict()
  .refine(sameJob, { message: "a job's run is named job:<name>:…" });

/**
 * What a job's workflow sends with `Authorization: Bearer <GitHub OIDC
 * JWT>`, whose `aud` names the workspace (`<origin>/w/<workspace>`), from
 * its reporting jobs, never from the job that runs the agent, which gets
 * no OIDC token:
 *
 * - `started`, from a job that runs before it: the run, what started it,
 *   and when it ends at the latest.
 * - `finished`, from a job that runs after it: GitHub's `result` for it,
 *   which the agent can't write, and the outcome and exit code it
 *   reported, as hints the server keeps only when they're valid and
 *   agree with the result.
 *
 * The repository, its run and attempt come from the token; the attempt
 * is the GitHub run attempt (one invocation, attempt 1, whatever retries
 * ran inside it). The workflow must be this job's
 * (`.github/workflows/nodrail-job-<job>.yml`).
 */
const workflowCommon = {
  job: jobName,
  trigger: z.enum(jobTriggers),
  at: instant,
};

const workflowEvent = z.discriminatedUnion("event", [
  z
    .object({
      ...workflowCommon,
      event: z.literal("started"),
      deadline: instant,
    })
    .strict(),
  z
    .object({
      ...workflowCommon,
      event: z.literal("finished"),
      result: z.enum(githubResults),
      // Hints the agent's job wrote: one that isn't valid is dropped, never
      // the event, so a bad exit code can't blank GitHub's result.
      outcome: z.enum(endedOutcomes).optional().catch(undefined),
      exit_code: z
        .number()
        .int()
        .min(-1024)
        .max(1024)
        .nullable()
        .optional()
        .catch(undefined),
    })
    .strict(),
]);
export type WorkflowEvent = z.infer<typeof workflowEvent>;

export const actionsLifecycleInput = z
  .object({
    workspace: z.uuid(),
    environment: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    run: z.object({ key: jobRunKey }).strict(),
    lifecycle: workflowEvent,
  })
  .strict()
  .refine(sameJob, { message: "a job's run is named job:<name>:…" });
export type ActionsLifecycleInput = z.infer<typeof actionsLifecycleInput>;

/** A submitted body; past it the server answers 413. */
export const MAX_LIFECYCLE_BODY_BYTES = 4 * 1024;

/**
 * Why a workflow's lifecycle event was refused. The token, the verifier and
 * the body are read as evidence reads them, so those refusals are
 * evidence's own (`token-invalid`, `verifier-unknown`, …).
 */
export const lifecycleRejections = {
  /** Not JSON, or not the shape above, or a time too far from now. */
  "invalid-input": 422,
  /** Over {@link MAX_LIFECYCLE_BODY_BYTES}. */
  "too-large": 413,
  /** No verifier for that workflow was allowed to send job runs by an admin. */
  "runs-not-accepted": 403,
  /** The token's workflow isn't the job's own (`nodrail-job-<job>.yml`). */
  "workflow-mismatch": 403,
  /** The attempt is kept with another GitHub run, or another end. */
  "run-mismatch": 409,
} as const;
export type LifecycleRejection = keyof typeof lifecycleRejections;

/** What a recorded event answers; the same event again answers the same. */
export type LifecycleStoredDto = { recorded: true };
