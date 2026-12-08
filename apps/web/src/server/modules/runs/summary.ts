import "server-only";
import { z } from "zod";
import { activityQuery } from "@/contracts/v1/activity-query";
import type {
  RunHoldDto,
  RunListDto,
  RunStatus,
  RunSummaryDto,
} from "@/contracts/v1/runs";
import {
  AppError,
  decodeCursor,
  encodeCursor,
  parseInput,
  parseRows,
  type WorkspaceContext,
} from "@/server/db/context";
import { escapeLike, sinceFor } from "@/server/modules/activity/source";
import type { RunUsageDto } from "@/contracts/v1/usage";
import { connectedRunKey, usageByRun } from "@/server/modules/usage/reads";
import { stopColumns, stopRow, toStop } from "@/server/modules/stops/columns";
import type { PrOutcomeDto } from "@/contracts/v1/outcomes";
import { outcomesByRunKey } from "@/server/modules/outcomes/reads";
import { findEnvironment } from "@/server/modules/workspaces";
import {
  RUN_ACTIVITY_SQL,
  runActivityJson,
} from "@/server/modules/coordination";
import {
  JOB_ATTEMPT_JOIN,
  jobRunsFilter,
  inputRunRefs,
  RUN_JOB_SQL,
  runIdsOf,
  runJobJson,
  toRunJob,
} from "@/server/modules/job-runs/reads";

const PAGE_SIZE = 50;

const summaryRow = z.object({
  id: z.uuid(),
  key: z.string(),
  key_ref: z.string(),
  keys: z.record(z.string(), z.string()),
  installation_id: z.uuid(),
  installation_name: z.string(),
  agent_key: z.string().nullable(),
  created_at: z.date(),
  last_activity_at: z.date(),
  cursor_at: z.string(),
  steps: z.number(),
  actions: z.number(),
  held: z.number(),
  running: z.boolean(),
  agents: z.array(
    z.object({
      agent: z.string(),
      steps: z.number(),
      verdict: z.string().nullable(),
      finished: z.boolean(),
    }),
  ),
  holding: z.custom<RunHoldDto>().nullable(),
  ...stopRow,
  active: runActivityJson,
  job: runJobJson,
});

const decisionCallers = `
  SELECT caller.external_key AS agent, ar.agent_id, ar.run_seq
  FROM nodrail.action_requests ar
  JOIN nodrail.agents caller ON caller.workspace_id = ar.workspace_id AND caller.id = ar.agent_id
  WHERE ar.workspace_id = r.workspace_id AND ar.run_id = r.id
    AND i.enrollment_project_id IS NOT NULL`;

/** Each run with its counts, its callers and what holds it now. */
const summarySelect = `
  SELECT r.id, r.key, r.key_ref, r.keys, r.installation_id, i.name AS installation_name, COALESCE(primary_caller.agent, a.external_key) AS agent_key,
         r.created_at, r.last_activity_at, r.last_activity_at::text AS cursor_at,
         (SELECT count(*)::int FROM nodrail.run_steps s
          WHERE s.workspace_id = r.workspace_id AND s.run_id = r.id) AS steps,
         (SELECT count(*)::int FROM nodrail.action_requests ar
          WHERE ar.workspace_id = r.workspace_id AND ar.run_id = r.id) AS actions,
         (SELECT count(*)::int FROM nodrail.action_requests ar
          WHERE ar.workspace_id = r.workspace_id AND ar.run_id = r.id
            AND ar.run_hold IS NOT NULL) AS held,
         EXISTS (SELECT 1 FROM nodrail.run_steps s
          WHERE s.workspace_id = r.workspace_id AND s.run_id = r.id
            AND s.started_at IS NOT NULL AND s.finished_at IS NULL) AS running,
         (SELECT COALESCE(json_agg(json_build_object(
                   'agent', g.agent, 'steps', g.steps, 'verdict', g.verdict,
                   'finished', g.finished) ORDER BY g.first_seq NULLS LAST, g.agent),
                 '[]'::json)
          FROM (SELECT s.agent, count(*) FILTER (WHERE s.is_step)::int AS steps, min(s.started_seq) AS first_seq,
                       (array_agg(s.verdict ORDER BY s.is_step DESC, s.started_seq DESC NULLS LAST))[1] AS verdict,
                       (array_agg(s.finished_at IS NOT NULL
                                  ORDER BY s.is_step DESC, s.started_seq DESC NULLS LAST))[1] AS finished
                FROM (
                  SELECT step.agent, step.started_seq, step.verdict, step.finished_at, true AS is_step
                  FROM nodrail.run_steps step
                  WHERE step.workspace_id = r.workspace_id AND step.run_id = r.id
                  UNION ALL
                  SELECT decision.agent, decision.run_seq, NULL, NULL, false
                  FROM (${decisionCallers}) decision
                ) s
                GROUP BY s.agent) g) AS agents,
         (SELECT ar.run_hold
          FROM nodrail.action_requests ar
          WHERE ar.workspace_id = r.workspace_id AND ar.run_id = r.id AND ar.access_epoch > 0
          ORDER BY ar.run_seq DESC NULLS LAST, ar.created_at DESC
          LIMIT 1) AS holding,
         ${stopColumns},
         ${RUN_ACTIVITY_SQL("r")} AS active,
         ${RUN_JOB_SQL("r")} AS job
  FROM nodrail.runs r
  JOIN nodrail.installations i
    ON i.workspace_id = r.workspace_id AND i.id = r.installation_id
  LEFT JOIN nodrail.agents a
    ON a.workspace_id = r.workspace_id AND a.id = i.agent_id
  LEFT JOIN LATERAL (
    SELECT decision.agent FROM (${decisionCallers}) decision
    ORDER BY (decision.agent_id <> i.agent_id) DESC, decision.run_seq DESC
    LIMIT 1
  ) primary_caller ON true
  ${JOB_ATTEMPT_JOIN("r")}`;

/**
 * A job's run stands as its newest attempt: as it ended, or `unknown`
 * past its deadline; while it runs, held or running. Any other run: held,
 * a step running, or idle.
 */
function statusOf(row: SummaryRow): RunStatus {
  if (row.job?.outcome) return row.job.outcome;
  if (row.holding) return "held";
  return row.running || row.job ? "running" : "idle";
}

type SummaryRow = z.infer<typeof summaryRow>;

/** The rows as summaries, with each run's measured usage. */
async function summaries(
  context: WorkspaceContext,
  environmentId: string,
  rows: SummaryRow[],
): Promise<RunSummaryDto[]> {
  const runs = rows.map((row) => ({
    installationId: row.installation_id,
    keyRef: row.key_ref,
  }));
  const usage = await usageByRun(context, environmentId, runs);
  const runIds = await runIdsOf(
    context,
    environmentId,
    inputRunRefs(rows.map((row) => row.job)),
  );
  const outcomes = await outcomesByRunKey(
    context,
    environmentId,
    rows.map((row) => row.key),
  );
  return rows.map((row, at) =>
    toSummary(row, {
      usage: usage.get(connectedRunKey(runs[at]!)) ?? null,
      outcome: outcomes.get(row.key) ?? null,
      runIds,
    }),
  );
}

const toSummary = (
  row: SummaryRow,
  {
    usage,
    outcome,
    runIds,
  }: {
    usage: RunUsageDto | null;
    outcome: PrOutcomeDto | null;
    runIds: ReadonlyMap<string, string>;
  },
): RunSummaryDto => ({
  id: row.id,
  key: row.key,
  keys: row.keys,
  installationName: row.installation_name,
  agentKey: row.agent_key,
  createdAt: row.created_at.toISOString(),
  lastActivityAt: row.last_activity_at.toISOString(),
  steps: row.steps,
  actions: row.actions,
  held: row.held,
  agents: row.agents,
  holding: row.holding
    ? {
        kind: row.holding.kind,
        name: row.holding.name,
        missing: row.holding.missing ?? [],
      }
    : null,
  status: statusOf(row),
  usage,
  stop: toStop(row),
  active: row.active,
  outcome,
  job: toRunJob(row.job, runIds),
});

/** Runs with an action this outcome describes; the event list's outcomes. */
const outcomeExists = `
  ($6::text IS NULL OR EXISTS (
    SELECT 1 FROM nodrail.action_requests ar
    WHERE ar.workspace_id = r.workspace_id AND ar.run_id = r.id AND CASE $6
      WHEN 'allowed' THEN ar.initial_evaluation = 'ready'
      WHEN 'denied' THEN ar.initial_evaluation = 'denied'
      WHEN 'held' THEN ar.run_hold IS NOT NULL
    END))`;

/**
 * Runs in this environment, the most recently active first, narrowed by
 * Activity's shared filters (search, agent, outcome and time range), to
 * values of declared keys (through runs_by_keys), and to a declared job
 * and how its newest attempt stands.
 */
export async function listRuns(
  context: WorkspaceContext,
  environmentSlug: string,
  rawQuery: unknown = {},
  pageSize = PAGE_SIZE,
): Promise<RunListDto> {
  const query = parseInput(activityQuery, rawQuery);
  const environment = await findEnvironment(context, environmentSlug);
  const cursor = decodeCursor(query.cursor);
  const rows = parseRows(
    summaryRow,
    await context.manager.query(
      `${summarySelect}
       WHERE r.workspace_id = $1 AND r.environment_id = $2
         AND ($3::text IS NULL
              OR concat_ws(' ', r.key, (SELECT string_agg(v, ' ') FROM jsonb_each_text(r.keys) AS k(n, v)), i.name, COALESCE(primary_caller.agent, a.external_key)) ILIKE $3
              OR EXISTS (SELECT 1 FROM (${decisionCallers}) d WHERE d.agent ILIKE $3))
         AND ($4::text IS NULL OR COALESCE(primary_caller.agent, a.external_key) = $4
              OR EXISTS (SELECT 1 FROM (${decisionCallers}) d WHERE d.agent = $4))
         AND ($5::interval IS NULL
              OR r.last_activity_at >= clock_timestamp() - $5::interval)
         AND ${outcomeExists}
         AND ($7::timestamptz IS NULL
              OR (r.last_activity_at, r.id) < ($7::timestamptz, $8::uuid))
         AND ($10::jsonb IS NULL OR r.keys @> $10::jsonb)
         ${jobRunsFilter("r", { workspace: "$1", environment: "$2" }, { param: "$11", on: !!query.job }, { param: "$12", on: query.job_outcome !== "all" })}
       ORDER BY r.last_activity_at DESC, r.id DESC
       LIMIT $9`,
      [
        context.workspaceId,
        environment.id,
        query.q ? `%${escapeLike(query.q)}%` : null,
        query.agent || null,
        sinceFor(query.range),
        query.outcome === "all" ? null : query.outcome,
        cursor.at,
        cursor.id,
        pageSize + 1,
        Object.keys(query.keys).length ? query.keys : null,
        // Read only when filtering by them (jobRunsFilter).
        query.job || null,
        query.job_outcome === "all" ? null : query.job_outcome,
      ],
    ),
  );
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  return {
    runs: await summaries(context, environment.id, page),
    nextCursor:
      rows.length > pageSize && last
        ? encodeCursor(last.cursor_at, last.id)
        : null,
  };
}

/** One run's summary. Hidden unless the database shows it to this person. */
export async function getRunSummary(
  context: WorkspaceContext,
  environmentSlug: string,
  runId: string,
): Promise<RunSummaryDto> {
  if (!z.uuid().safeParse(runId).success) throw new AppError("NOT_FOUND");
  const environment = await findEnvironment(context, environmentSlug);
  const [row] = parseRows(
    summaryRow,
    await context.manager.query(
      `${summarySelect}
       WHERE r.workspace_id = $1 AND r.environment_id = $2 AND r.id = $3`,
      [context.workspaceId, environment.id, runId],
    ),
  );
  if (!row) throw new AppError("NOT_FOUND");
  const [summary] = await summaries(context, environment.id, [row]);
  return summary!;
}

/** How far back held runs are looked for; older ones are not news. */
const HELD_WITHIN = "7 days";

/** Runs a gate or budget holds now, the most recently active first. */
export async function listHeldRuns(
  context: WorkspaceContext,
  environmentSlug: string,
  limit: number,
): Promise<RunSummaryDto[]> {
  const environment = await findEnvironment(context, environmentSlug);
  const rows = parseRows(
    summaryRow,
    await context.manager.query(
      `SELECT * FROM (
         ${summarySelect}
         WHERE r.workspace_id = $1 AND r.environment_id = $2
           AND r.last_activity_at >= clock_timestamp() - $3::interval
       ) run
       WHERE run.holding IS NOT NULL
       ORDER BY run.last_activity_at DESC, run.id DESC
       LIMIT $4`,
      [context.workspaceId, environment.id, HELD_WITHIN, limit],
    ),
  );
  return summaries(context, environment.id, rows);
}
