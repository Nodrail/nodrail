import "server-only";
import { z } from "zod";
import {
  githubRunUrl,
  jobOutcomes,
  RUN_ATTEMPTS_SHOWN,
  type JobInsightsDto,
  type JobOutcome,
  type JobRunner,
  type JobTrigger,
  type OutcomeBasis,
  type RunJobDto,
} from "@/contracts/v1/job-runs";
import { LIFECYCLE_SKEW_SECONDS } from "@/contracts/v1/job-lifecycle";
import type { ReportWindow } from "@/contracts/v1/reports";
import { parseRows, type WorkspaceContext } from "@/server/db/context";
import { windowArgs, windowStart } from "@/server/modules/insights/window";
import { findEnvironment } from "@/server/modules/workspaces";

/**
 * A run's attempts, `a`, of the run `r`: found by its key in its
 * environment, its installation's own, and any a job's workflow sent,
 * since a workflow's attempt comes before, or without, a run of an
 * installation.
 */
const attemptsOf = (r: string) =>
  `a.workspace_id = ${r}.workspace_id AND a.environment_id = ${r}.environment_id
   AND a.run_key = ${r}.key
   AND (a.installation_id = ${r}.installation_id OR a.verifier_id IS NOT NULL)`;

/** How attempt `a` stands: as it ended, `unknown` past its deadline, else null. */
const standing = `COALESCE(a.outcome,
  CASE WHEN a.deadline_at < clock_timestamp() THEN 'unknown' END)`;

/** Newest first: by when it started, or ended without starting. */
const newestFirst = `COALESCE(a.started_at, a.finished_at) DESC, a.attempt DESC,
  a.received_at DESC`;

/**
 * The run's newest attempt, `job_attempt`, as a lateral join of the runs
 * list: its job, trigger and how it stands, which the list filters by.
 */
export const JOB_ATTEMPT_JOIN = (r: string) => `
  LEFT JOIN LATERAL (
    SELECT a.job, a.trigger, ${standing} AS outcome
    FROM nodrail.run_attempts a
    WHERE ${attemptsOf(r)}
    ORDER BY ${newestFirst}
    LIMIT 1
  ) job_attempt ON true`;

/**
 * Narrows the runs list (`r`) to a declared job's runs, and to those whose
 * newest attempt stands as `outcome`, each given as its parameter, which
 * holds null for no filter (and is then read only for its type). The run keys come from the attempts first, by
 * `run_attempts_by_job` and `run_attempts_by_run`, so only those runs'
 * newest attempts are read; `job_attempt` then holds each to its newest.
 */
export function jobRunsFilter(
  r: string,
  at: { workspace: string; environment: string },
  job: { param: string; on: boolean },
  outcome: { param: string; on: boolean },
) {
  const keys = (where: string) =>
    `${r}.key IN (SELECT a.run_key FROM nodrail.run_attempts a
       WHERE a.workspace_id = ${at.workspace}
         AND a.environment_id = ${at.environment} AND ${where})`;
  const by = (
    on: { param: string; on: boolean },
    column: string,
    of: string,
  ) =>
    on.on
      ? `AND ${keys(`${of} = ${on.param}`)} AND job_attempt.${column} = ${on.param}`
      : `AND ${on.param}::text IS NULL`;
  return [by(job, "job", "a.job"), by(outcome, "outcome", standing)].join("\n");
}

/**
 * The run's job as JSON, its newest attempts with it, each with its inputs
 * as kept (`runIdsOf` maps their steps' run refs to runs, in a query of
 * its own: a reference to the runs table here slows the whole summary's
 * plan); null for other runs.
 */
export const RUN_JOB_SQL = (r: string) => `
  CASE WHEN job_attempt.job IS NULL THEN NULL ELSE json_build_object(
    'name', job_attempt.job, 'trigger', job_attempt.trigger,
    'outcome', job_attempt.outcome,
    'attempts', (
      SELECT json_agg(shown ORDER BY shown.place)
      FROM (
        SELECT row_number() OVER (ORDER BY ${newestFirst}) AS place,
               a.invocation, a.attempt, a.trigger, a.runner,
               a.started_at, a.finished_at, ${standing} AS outcome,
               a.exit_code, a.outcome_basis, a.github_repository, a.github_run_id,
               a.github_run_attempt, a.inputs
        FROM nodrail.run_attempts a
        WHERE ${attemptsOf(r)}
        ORDER BY ${newestFirst}
        LIMIT ${RUN_ATTEMPTS_SHOWN}
      ) shown)
  ) END`;

const at = z.string().nullable();

/** An input as `run_attempts.inputs` keeps it: its steps by run ref. */
const keptInput = z.object({
  name: z.string(),
  query: z.string(),
  digest: z.string().nullish(),
  source: z.enum(["local", "cloud"]),
  count: z.number(),
  steps: z.array(z.object({ run: z.string(), step: z.string() })),
});

/** The job column as the runs list reads it. */
export const runJobJson = z
  .object({
    name: z.string(),
    trigger: z.custom<JobTrigger>(),
    outcome: z.custom<JobOutcome>().nullable(),
    attempts: z.array(
      z.object({
        invocation: z.string(),
        attempt: z.number(),
        trigger: z.custom<JobTrigger>(),
        runner: z.custom<JobRunner>(),
        started_at: at,
        finished_at: at,
        outcome: z.custom<JobOutcome>().nullable(),
        exit_code: z.number().nullable(),
        outcome_basis: z.custom<OutcomeBasis>().nullable(),
        github_repository: z.string().nullable(),
        github_run_id: z.string().nullable(),
        github_run_attempt: z.number().nullable(),
        inputs: z.array(keptInput).nullish(),
      }),
    ),
  })
  .nullable();

const iso = (value: string | null) =>
  value === null ? null : new Date(value).toISOString();

type RunJobRow = z.infer<typeof runJobJson>;

/** The run refs the jobs' attempts' inputs name, each once. */
export const inputRunRefs = (jobs: readonly RunJobRow[]) => [
  ...new Set(
    jobs.flatMap((job) =>
      (job?.attempts ?? []).flatMap((a) =>
        (a.inputs ?? []).flatMap((input) =>
          input.steps.map((step) => step.run),
        ),
      ),
    ),
  ),
];

/**
 * Each run ref's run in this environment (by `runs_key_ref`), the newest
 * when two installations share a key; one indexed read for a whole list.
 */
export async function runIdsOf(
  context: WorkspaceContext,
  environmentId: string,
  refs: readonly string[],
): Promise<Map<string, string>> {
  if (!refs.length) return new Map();
  const rows: { key_ref: string; id: string }[] = await context.manager.query(
    `SELECT DISTINCT ON (key_ref) key_ref, id FROM nodrail.runs
     WHERE workspace_id = $1 AND environment_id = $2
       AND key_ref = ANY($3::text[])
     ORDER BY key_ref, last_activity_at DESC`,
    [context.workspaceId, environmentId, refs],
  );
  return new Map(rows.map((row) => [row.key_ref, row.id]));
}

/** The run's job as its summary carries it, with a link to each GitHub run. */
export function toRunJob(
  row: RunJobRow,
  runIds: ReadonlyMap<string, string> = new Map(),
): RunJobDto | null {
  if (!row) return null;
  return {
    name: row.name,
    trigger: row.trigger,
    outcome: row.outcome,
    attempts: row.attempts.map((a) => ({
      invocation: a.invocation,
      attempt: a.attempt,
      trigger: a.trigger,
      runner: a.runner,
      startedAt: iso(a.started_at),
      finishedAt: iso(a.finished_at),
      outcome: a.outcome,
      exitCode: a.exit_code,
      outcomeBasis: a.outcome_basis,
      inputs: (a.inputs ?? []).map((input) => ({
        name: input.name,
        query: input.query,
        digest: input.digest ?? null,
        source: input.source,
        count: input.count,
        steps: input.steps.map((step) => ({
          step: step.step,
          runId: runIds.get(step.run) ?? null,
        })),
      })),
      github:
        a.github_repository && a.github_run_id && a.github_run_attempt
          ? {
              repository: a.github_repository,
              runId: a.github_run_id,
              runAttempt: a.github_run_attempt,
              url: githubRunUrl(
                a.github_repository,
                a.github_run_id,
                a.github_run_attempt,
              ),
            }
          : null,
    })),
  };
}

/** The jobs with an attempt in this environment, by name: the list's filter. */
export async function listJobNames(
  context: WorkspaceContext,
  environmentSlug: string,
): Promise<string[]> {
  const environment = await findEnvironment(context, environmentSlug);
  const rows: { job: string }[] = await context.manager.query(
    `SELECT DISTINCT a.job FROM nodrail.run_attempts a
     WHERE a.workspace_id = $1 AND a.environment_id = $2
     ORDER BY a.job LIMIT 200`,
    [context.workspaceId, environment.id],
  );
  return rows.map((row) => row.job);
}

const countsRow = z.object({
  job: z.string(),
  attempts: z.number(),
  running: z.number(),
  ...Object.fromEntries(jobOutcomes.map((outcome) => [outcome, z.number()])),
});

/**
 * Each job's attempts that started (or ended without starting) in the
 * window, by how they stand: as they ended, `unknown` past their deadline,
 * or still running.
 */
export async function jobInsights(
  context: WorkspaceContext,
  environmentSlug: string,
  days: ReportWindow,
): Promise<JobInsightsDto> {
  const { args } = await windowArgs(context, environmentSlug, days);
  const rows = parseRows(
    countsRow,
    await context.manager.query(
      `SELECT a.job, count(*)::int AS attempts,
              count(*) FILTER (WHERE ${standing} IS NULL)::int AS running,
              ${jobOutcomes
                .map(
                  (outcome) =>
                    `count(*) FILTER (WHERE ${standing} = '${outcome}')::int AS ${outcome}`,
                )
                .join(",\n              ")}
       FROM nodrail.run_attempts a
       WHERE a.workspace_id = $1 AND a.environment_id = $2
         -- An attempt comes after its first event, but for clock skew: by
         -- run_attempts_by_arrival, then by its own time.
         AND a.received_at >= ${windowStart} - interval '${LIFECYCLE_SKEW_SECONDS} seconds'
         AND COALESCE(a.started_at, a.finished_at) >= ${windowStart}
       GROUP BY a.job
       ORDER BY a.job`,
      args,
    ),
  );
  return {
    days,
    jobs: rows.map((row) => ({
      job: row.job,
      attempts: row.attempts,
      running: row.running,
      outcomes: Object.fromEntries(
        jobOutcomes.map((outcome) => [
          outcome,
          (row as unknown as Record<string, number>)[outcome] ?? 0,
        ]),
      ) as Record<JobOutcome, number>,
    })),
  };
}
