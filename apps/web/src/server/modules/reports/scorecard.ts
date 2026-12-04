import "server-only";
import { z } from "zod";
import { seesWholeWorkspace } from "@/contracts/v1/access";
import { outcomeRangeFor } from "@/contracts/v1/outcomes";
import type { ReportWindow } from "@/contracts/v1/reports";
import { parseRows, type WorkspaceContext } from "@/server/db/context";
import { windowStart } from "@/server/modules/insights/window";
import {
  outcomeInsights,
  UNMEASURED_KEY,
} from "@/server/modules/outcomes/reads";
import { storedRunPolicy } from "@/server/modules/runs/policy";
import { BREAKDOWN, usageBy, visible } from "@/server/modules/usage/reads";
import { findEnvironment } from "@/server/modules/workspaces";
import { loadRows } from "./index";
import {
  scorecardFirstPass,
  scorecardGateCounts,
  type ReportAction,
  type ReportStep,
} from "./compute";

type Options = { days: ReportWindow; by: "agent" | "issue"; agent?: string };
const localStep = z.object({
  run_id: z.string(),
  step: z.string(),
  agent: z.string(),
  verdict: z.string().nullable(),
  at: z.date(),
  issue: z.string().nullable(),
});

async function reportedSteps(
  context: WorkspaceContext,
  environment: string,
  days: ReportWindow,
) {
  return parseRows(
    localStep,
    await context.manager.query(
      `WITH finishes AS (
       SELECT concat_ws('/', e.user_id, coalesce(e.project_id::text, 'unbound:' || e.project),
                coalesce(e.machine, '-'), e.run) AS run_id,
              e.step, e.agent, e.details->>'verdict' AS verdict,
              e.occurred_at AS at, e.issue_key AS issue, e.id
       FROM nodrail.reported_events e
       WHERE e.workspace_id = $1 AND e.environment_id = $2
         AND e.occurred_at >= ${windowStart}
         AND e.kind = 'run.event' AND e.source = 'local' AND e.run_event = 'step.finished'
         AND e.run IS NOT NULL AND e.step IS NOT NULL AND e.agent IS NOT NULL
         AND ($4 OR e.user_id = $5)
     )
     SELECT DISTINCT ON (run_id, step) run_id, step, agent, verdict, at, issue
     FROM finishes ORDER BY run_id, step, at DESC, id DESC`,
      [
        context.workspaceId,
        environment,
        days,
        seesWholeWorkspace(context.role),
        context.principal.userId,
      ],
    ),
  );
}

type Group = {
  steps: ReportStep[];
  actions: ReportAction[];
  runs: Set<string>;
};

export async function getScorecard(
  context: WorkspaceContext,
  environmentSlug: string,
  { days, by, agent }: Options,
) {
  const environment = await findEnvironment(context, environmentSlug);
  const args = [context.workspaceId, environment.id, days];
  const policy = await storedRunPolicy(context, environment.id);
  const connected = await loadRows(context, args, policy.gates);
  const reported = await reportedSteps(context, environment.id, days);
  const issues = new Map(connected.runs.map((run) => [run.id, run.issue_key]));
  const groups = new Map<string, Group>();
  const filter = agent?.toLowerCase();
  const group = (key: string) => {
    let existing = groups.get(key);
    if (!existing) {
      existing = { steps: [], actions: [], runs: new Set() };
      groups.set(key, existing);
    }
    return existing;
  };
  const rowsFor = (
    name: string,
    issue: string | null | undefined,
    run: string,
  ) => {
    const normalized = name.toLowerCase();
    if (filter !== undefined && normalized !== filter) return null;
    const row = group(by === "agent" ? normalized : (issue ?? ""));
    row.runs.add(run);
    return row;
  };
  for (const step of connected.steps)
    if (step.finishedAt)
      rowsFor(step.agent, issues.get(step.runId), step.runId)?.steps.push(step);
  for (const action of connected.actions)
    rowsFor(action.agent, issues.get(action.runId), action.runId)?.actions.push(
      action,
    );
  for (const local of reported) {
    const runId = `reported:${local.run_id}`;
    rowsFor(local.agent, local.issue, runId)?.steps.push({
      runId,
      stepKey: local.step,
      agent: local.agent,
      startedAt: null,
      finishedAt: local.at,
      verdict: local.verdict,
    });
  }

  const scope = visible(context, 4);
  const usage = await usageBy(
    context,
    by === "issue" ? BREAKDOWN.issue.key : "coalesce(lower(p.agent_name), '')",
    `p.workspace_id = $1 AND p.environment_id = $2
     AND p.window_end >= ${windowStart} AND ${scope.where}
     AND ($6::text IS NULL OR lower(p.agent_name) = $6)`,
    [...args, ...scope.params, filter ?? null],
  );
  const outcomes =
    by === "issue" && filter !== undefined
      ? null
      : await outcomeInsights(
          context,
          environmentSlug,
          outcomeRangeFor(days),
          by,
        );
  const byOutcome = new Map(
    (outcomes?.rows ?? []).flatMap((row) => {
      if (row.key === "" || row.key === UNMEASURED_KEY) return [];
      const key = by === "issue" ? row.key : row.label.toLowerCase();
      if (by === "agent" && filter !== undefined && key !== filter) return [];
      return [[key, row] as const];
    }),
  );
  for (const key of usage.keys()) group(key);
  for (const key of byOutcome.keys()) group(key);

  return {
    source: "cloud" as const,
    days,
    by,
    outcomesTruncated: outcomes?.truncated ?? false,
    rows: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, row]) => {
        const verdicts = new Map<string | null, number>();
        for (const { verdict } of row.steps) {
          const name = verdict?.toLowerCase() ?? null;
          verdicts.set(name, (verdicts.get(name) ?? 0) + 1);
        }
        const measured = usage.get(key);
        const shipped = byOutcome.get(key);
        return {
          key: key || null,
          runs: row.runs.size,
          steps: row.steps.length,
          verdicts: [...verdicts].map(([verdict, count]) => ({
            verdict,
            count,
          })),
          firstPass: scorecardFirstPass(row.steps, policy.gates),
          gate: scorecardGateCounts(row.actions, policy.gates),
          measuredUsage: measured
            ? { costUsd: measured.costUsd, tokens: measured.tokens }
            : null,
          outcomes: shipped
            ? {
                merged: shipped.merged,
                surviving: shipped.surviving,
                costPerMergedUsd: shipped.costPerMergedUsd,
                costPerSurvivingUsd: shipped.costPerSurvivingUsd,
              }
            : null,
        };
      }),
  };
}
